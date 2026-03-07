# Containerized Lambda Deployment Guide

This document explains how to build and deploy the `podcastPipeline` Lambda as a containerized image with ffmpeg included.

## Why Containerize?

The standard AWS Lambda runtime does not include ffmpeg. We need it to:
- Convert MP3 → WAV (16kHz, mono, pcm_s16le format required by Whisper)
- Containerizing allows us to include ffmpeg while remaining on Lambda (no additional EC2/ECS costs)

## Prerequisites

1. **Docker** installed locally
2. **AWS CLI** configured with appropriate credentials
3. **AWS ECR** access (Elastic Container Registry)

## Architecture

```
Local Development
       ↓
   Docker Build
       ↓
ECR (AWS registry)
       ↓
Lambda Container Image
       ↓
serverless deploy
```

## Step 1: Build and Push Docker Image

### Option A: Automated Script (Recommended)

```bash
# Make script executable
chmod +x build-and-push-docker.sh

# Build and push with default tag
./build-and-push-docker.sh

# Or specify a custom tag
./build-and-push-docker.sh v1.0.0
```

The script will:
1. ✅ Create ECR repository if it doesn't exist
2. ✅ Authenticate with AWS ECR
3. ✅ Build Docker image with ffmpeg
4. ✅ Push to ECR
5. ✅ Output the image URI for serverless.yml

### Option B: Manual Steps

```bash
# 1. Get AWS Account ID
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
AWS_REGION=us-east-1  # Change as needed

# 2. Create ECR repository
aws ecr create-repository \
  --repository-name pod-block-worker \
  --region $AWS_REGION

# 3. Login to ECR
aws ecr get-login-password --region $AWS_REGION | \
  docker login --username AWS --password-stdin $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com

# 4. Build Docker image
docker build \
  --platform linux/amd64 \
  -t $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/pod-block-worker:latest .

# 5. Push to ECR
docker push $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/pod-block-worker:latest
```

## Step 2: Update serverless.yml

The `podcastPipeline` function is already configured to use the container image. The `serverless.yml` uses variable substitution:

```yaml
podcastPipeline:
  image: ${aws:accountId}.dkr.ecr.${aws:region}.amazonaws.com/pod-block-worker:latest
```

Serverless Framework will automatically:
- Resolve `${aws:accountId}` to your AWS account ID
- Resolve `${aws:region}` to your specified region
- Pull the image from ECR during deployment

## Step 3: Deploy

```bash
# Deploy the entire stack (including containerized Lambda)
sls deploy
```

Serverless will:
1. Create/update the Lambda function using the container image from ECR
2. Set up IAM roles
3. Configure SQS event source
4. Create Step Functions state machine
5. Update DynamoDB tables and S3 bucket

## Verification

### Check Lambda Function
```bash
# View the deployed Lambda function
aws lambda get-function --function-name pod-block-worker-dev-podcastPipeline

# Check if it's using the container image
aws lambda get-function-code --function-name pod-block-worker-dev-podcastPipeline
```

### Test the Pipeline
```bash
# Trigger a test SQS message
aws sqs send-message \
  --queue-url <YOUR_QUEUE_URL> \
  --message-body '{"episode_guid":"test-123","mp3_rss_link":"https://example.com/episode.mp3","podcast_id":"podcast-1","title":"Test Episode","description":"Test","date_published":"2026-02-28"}' \
  --message-attributes 'eventType={StringValue="Podcast:Published",DataType="String"}'
```

### Monitor Execution
```bash
# View Lambda logs
sls logs -f podcastPipeline --tail

# View Step Functions execution
aws stepfunctions list-executions \
  --state-machine-arn <STATE_MACHINE_ARN> \
  --region us-east-1
```

## Dockerfile Explanation

```dockerfile
FROM public.ecr.aws/lambda/nodejs:20
```
- Base image: AWS Lambda Node.js 20 runtime (optimized for Lambda)

```dockerfile
RUN yum install -y ffmpeg
```
- Install ffmpeg for audio conversion
- Uses yum package manager (available in Amazon Linux 2 base)
- Final image size: ~800MB (fits within Lambda limits)

```dockerfile
RUN npm install --only=production
COPY src/ ./src/
RUN tsc
```
- Install production dependencies only
- Copy TypeScript source
- Compile to JavaScript
- Lambda will execute the compiled code in `dist/`

## Cost Impact

- **Container Storage**: ~$0.10/month in ECR (minimal)
- **Lambda Execution**: No additional cost vs. ZIP deployment
- **Cold Start**: ~2-3s additional (vs. 500ms for ZIP)
  - First invocation includes pulling the container image
  - Subsequent invocations reuse the container

## Optimization Tips

### Reduce Docker Image Size
```dockerfile
# Install only ffmpeg binary (not full yum repo)
RUN yum install -y --setopt=tsflags=nodocs ffmpeg && \
    yum clean all && rm -rf /var/cache/yum/* /tmp/*
```

Result: ~700MB image (vs. 800MB)

### Use Lambda Layers for ffmpeg
If image size becomes critical, consider:
1. Creating an ffmpeg Lambda Layer (~200MB)
2. Keeping the Lambda handler as a simple ZIP
3. Trade-off: slightly more complex deployment

### Pre-compile WebAssembly Modules
If nodejs-whisper uses WASM compilation, pre-compile in the Docker build:
```dockerfile
RUN npm run build-wasm
```
Saves ~30 seconds of cold start time

## Troubleshooting

### "Image not found in ECR"
```bash
# Verify image was pushed
aws ecr describe-images --repository-name pod-block-worker

# Manually push if needed
docker push $AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/pod-block-worker:latest
```

### "ffmpeg: command not found"
- Verify Dockerfile was built with latest ffmpeg
- Check that `RUN yum install -y ffmpeg` succeeded
- Rebuild: `docker build --no-cache .`

### "Lambda timeout during ffmpeg conversion"
- Increase memory (more CPU): `memorySize: 2048`
- Increase timeout: `timeout: 900` (15 minutes)
- Check ffmpeg process: Add logging in podcastPipeline.handler.ts

### "ECR repository already exists"
Safe to ignore - deployment will proceed

## CI/CD Integration

### GitHub Actions Example
```yaml
name: Build and Push Lambda Image
on:
  push:
    branches: [main]
    paths: ['pod-block-worker/**']

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      
      - name: Configure AWS credentials
        uses: aws-actions/configure-aws-credentials@v2
        with:
          aws-access-key-id: ${{ secrets.AWS_ACCESS_KEY_ID }}
          aws-secret-access-key: ${{ secrets.AWS_SECRET_ACCESS_KEY }}
          aws-region: us-east-1
      
      - name: Build and push Docker image
        run: |
          cd pod-block-worker
          ./build-and-push-docker.sh ${{ github.sha }}
      
      - name: Deploy with Serverless
        run: |
          cd pod-block-worker
          npm install -g serverless
          sls deploy
```

## Rollback

If a new image causes issues:

```bash
# Redeploy with previous image tag
./build-and-push-docker.sh v1.0.0  # Old working version
sls deploy
```

Lambda will pull the old image from ECR and redeploy automatically.
