# Copyright (c) 2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
FROM node:24-bookworm-slim
RUN npm install --global pnpm@12.4.1
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY mock-oauth2/package.json mock-oauth2/package.json
RUN pnpm install --filter @canton-network/mock-oauth2 --frozen-lockfile --ignore-scripts
COPY mock-oauth2/src/ mock-oauth2/src/
CMD ["pnpm", "--filter", "@canton-network/mock-oauth2", "start"]
