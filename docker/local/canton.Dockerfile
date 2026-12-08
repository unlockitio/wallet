# Copyright (c) 2026 Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
FROM eclipse-temurin:21-jre-noble
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
WORKDIR /app
COPY scripts/src/lib/version-config.json /tmp/version-config.json
# Match start:canton's mainnet default and verify the same release archive hash.
RUN version=$(sed -n '/"mainnet"/,/"splice"/s/.*"version": "\([^"]*\)".*/\1/p' /tmp/version-config.json) \
    && hash=$(sed -n '/"mainnet"/,/"splice"/s/.*"hash": "\([^"]*\)".*/\1/p' /tmp/version-config.json) \
    && curl --fail --location --retry 3 "https://www.canton.io/releases/canton-open-source-${version}.tar.gz" -o /tmp/canton.tar.gz \
    && echo "${hash}  /tmp/canton.tar.gz" | sha256sum --check \
    && mkdir /opt/canton \
    && tar -xzf /tmp/canton.tar.gz --strip-components=1 -C /opt/canton
COPY canton/ canton/
COPY docker/local/canton.conf docker/local/canton.conf
# Bootstrap also registers an IDP: rewrite only its JWKS URL in the image,
# preserving the public issuer and all checked-in host configuration.
RUN sed 's|jwksUrl = "http://127.0.0.1:8889/jwks"|jwksUrl = "http://oauth:8889/jwks"|' canton/mainnet/bootstrap.sc > /app/bootstrap.sc \
    && printf '\njava.nio.file.Files.write(java.nio.file.Paths.get("/app/bootstrap-complete"), Array.emptyByteArray)\nlogger.info("WALLET-COMPOSE-BOOTSTRAP-COMPLETE")\n' >> /app/bootstrap.sc
# Remove a previous marker on every container start: ledger storage is in memory.
ENTRYPOINT ["/bin/sh", "-c", "rm -f /app/bootstrap-complete; exec /opt/canton/bin/canton daemon --no-tty --config docker/local/canton.conf --bootstrap /app/bootstrap.sc --log-level-stdout=INFO --log-level-canton=INFO"]
