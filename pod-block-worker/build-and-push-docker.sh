#!/bin/bash

# Build and push Docker image for Containerized Lambda

set -e

# Configuration
AWS_REGION=${AWS_REGION:-us-east-1}
IMAGE_NAME="pod-block-worker"
IMAGE_TAG="${1:-latest}"

# Get AWS Account ID
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# ECR Repository URI
ECR_REPO="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${IMAGE_NAME}"

echo "Building Docker image for Lambda..."
echo "AWS Region: ${AWS_REGION}"
echo "AWS Account ID: ${AWS_ACCOUNT_ID}"
echo "ECR Repository: ${ECR_REPO}"
echo "Image Tag: ${IMAGE_TAG}"

# Create ECR repository if it doesn't exist
echo "Checking ECR repository..."
if ! aws ecr describe-repositories --repository-names "${IMAGE_NAME}" --region "${AWS_REGION}" 2>/dev/null; then
    echo "Creating ECR repository: ${IMAGE_NAME}"
    aws ecr create-repository \
        --repository-name "${IMAGE_NAME}" \
        --region "${AWS_REGION}" \
        --image-scanning-configuration scanOnPush=true \
        --image-tag-mutability MUTABLE
else
    echo "ECR repository already exists."
fi

# Login to ECR
echo "Logging in to ECR..."
aws ecr get-login-password --region "${AWS_REGION}" | docker login --username AWS --password-stdin "${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"

# Build Docker image
echo "Building Docker image: ${ECR_REPO}:${IMAGE_TAG}"
docker build \
    --platform linux/amd64 \
    -t "${ECR_REPO}:${IMAGE_TAG}" \
    -t "${ECR_REPO}:latest" \
    --provenance=false \
    .

# Push to ECR
echo "Pushing image to ECR..."
docker push "${ECR_REPO}:${IMAGE_TAG}"
docker push "${ECR_REPO}:latest"

echo ""
echo "✅ Successfully pushed Docker image to ECR"
echo "Image URI: ${ECR_REPO}:${IMAGE_TAG}"
echo ""
echo "Update serverless.yml with:"
echo "  image: ${ECR_REPO}:${IMAGE_TAG}"
