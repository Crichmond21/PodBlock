#!/bin/bash

# Build and push all Lambda service Docker images

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE_TAG="${1:-latest}"

echo "Building and pushing all Lambda service images with tag: ${IMAGE_TAG}"
echo ""

# Build consumer service
echo "=========================================="
echo "Building consumer service..."
echo "=========================================="
"${SCRIPT_DIR}/build-and-push.sh" "consumer" "Dockerfile.consumer" "pod-block-consumer" "${IMAGE_TAG}" "linux/arm64"
echo ""

# Build API service
echo "=========================================="
echo "Building api service..."
echo "=========================================="
"${SCRIPT_DIR}/build-and-push.sh" "api" "Dockerfile.podcast_data" "pod-block-podcast-data" "${IMAGE_TAG}" "linux/amd64"
echo ""

echo "=========================================="
echo "✅ All services built and pushed successfully!"
echo "=========================================="
