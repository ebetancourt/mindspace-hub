#!/bin/sh
# Production (deploy/compose.yaml): init.sql gives the app role its development password; replace it with
# APP_DB_PASSWORD. Runs once, when the data volume is first initialised.
set -eu
echo "ALTER ROLE mindspace_app PASSWORD :'pw';" | psql -v ON_ERROR_STOP=1 -v pw="$APP_DB_PASSWORD" -U "$POSTGRES_USER" -d "$POSTGRES_DB"
