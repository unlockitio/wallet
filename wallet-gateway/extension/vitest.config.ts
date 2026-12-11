// Copyright (c) 2025-2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { defineConfig, defineProject } from 'vitest/config'

export default defineConfig({
    test: {
        coverage: {
            // The utils tree is large and mostly untested; only the mode
            // files this package tests are measured, so the number reflects
            // them rather than being diluted. entrypoints stays as it was.
            include: [
                'entrypoints/**/*.ts',
                'utils/mode-transition.ts',
                'utils/popup-mode-transition.ts',
            ],
            exclude: [
                'entrypoints/**/*.test.ts',
                'entrypoints/**/*.d.ts',
                'entrypoints/**/rpc-gen/**',
                'utils/**/*.test.ts',
            ],
            provider: 'v8',
            reporter: ['text', 'html', 'lcov', 'json-summary'],
            thresholds: {
                lines: 0,
                functions: 0,
                branches: 0,
                statements: 0,
            },
        },
        projects: [
            defineProject({
                test: {
                    name: 'node',
                    environment: 'node',
                    include: ['entrypoints/**/*.test.ts', 'utils/**/*.test.ts'],
                },
            }),
        ],
    },
})
