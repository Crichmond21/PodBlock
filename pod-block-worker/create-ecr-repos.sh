#!/bin/bash

# Create ECR repositories for Lambda services

set -e

AWS_REGION=${AWS_REGION:-us-east-1}
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

REPOS=(
  "pod-block-producer"
  "pod-block-podcast-data"
  "pod-block-consumer"
)

echo "Creating ECR repositories in region ${AWS_REGION}..."
echo ""

for REPO in "${REPOS[@]}"; do
  echo "Checking repository: ${REPO}"
  
  # Check if repository already exists
  if aws ecr describe-repositories --repository-names "${REPO}" --region "${AWS_REGION}" 2>/dev/null; then
    echo "✓ Repository ${REPO} already exists"
  else
    echo "Creating repository ${REPO}..."
    aws ecr create-repository \
      --repository-name "${REPO}" \
      --region "${AWS_REGION}" \
      --image-scanning-configuration scanOnPush=true \
      --encryption-configuration encryptionType=AES
    echo "✓ Created repository ${REPO}"
  fi
  echo ""
done

echo "=========================================="
echo "✅ All ECR repositories ready!"
echo "=========================================="
