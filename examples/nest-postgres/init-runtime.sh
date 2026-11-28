#!/bin/sh
set -eu
: "${EXAMPLE_RUNTIME_PASSWORD:?runtime password is required}"
psql --set=ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --file /opt/init-runtime.sql
