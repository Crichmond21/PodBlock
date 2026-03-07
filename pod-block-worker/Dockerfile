FROM public.ecr.aws/lambda/nodejs:20

# Copy package files
COPY package*.json ./

# Install Node dependencies (includes dev dependencies needed for TypeScript compilation)
RUN npm install

# Copy source code
COPY src/ ./src/
COPY tsconfig.json ./

# Compile TypeScript
RUN npm install -g typescript && \
    tsc

# Copy the compiled files to Lambda handler location
RUN cp -r dist/* ${LAMBDA_TASK_ROOT}/

# Set the CMD to the Lambda handler
CMD [ "transactionHandlers/podcastPipeline.handler" ]
