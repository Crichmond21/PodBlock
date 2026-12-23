#!/bin/bash

# Generic build and push Docker image for Lambda functions
# Usage: ./build-and-push.sh <service-name> <dockerfile-name> <ecr-repository-name> [image-tag] [platform]
# Example: ./build-and-push.sh consumer Dockerfile.consumer pod-block-consumer latest linux/arm64

set -e

# Parse arguments
SERVICE_NAME="${1:?Error: SERVICE_NAME not provided}"
DOCKERFILE="${2:?Error: DOCKERFILE not provided}"
ECR_IMAGE_NAME="${3:?Error: ECR_IMAGE_NAME not provided}"
IMAGE_TAG="${4:-latest}"
PLATFORM="${5:-linux/amd64}"

# Configuration
AWS_REGION=${AWS_REGION:-us-east-1}

# Get AWS Account ID
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# ECR Repository URI
ECR_REPO="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_IMAGE_NAME}"

echo "Building Docker image for ${SERVICE_NAME}..."
echo "AWS Region: ${AWS_REGION}"
echo "AWS Account ID: ${AWS_ACCOUNT_ID}"
echo "ECR Repository: ${ECR_REPO}"
echo "Dockerfile: ${DOCKERFILE}"
echo "Image Tag: ${IMAGE_TAG}"
echo "Platform: ${PLATFORM}"

# Login to ECR
echo "Logging in to ECR..."
aws ecr get-login-password --region "${AWS_REGION}" | docker login --username AWS --password-stdin "${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"

# Build Docker image
echo "Building Docker image: ${ECR_REPO}:${IMAGE_TAG}"
docker build \
    --platform "${PLATFORM}" \
    -f "${DOCKERFILE}" \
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
