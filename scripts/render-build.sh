#!/usr/bin/env bash
# Build step on Render: installs the backend, and builds the website that it serves
set -euo pipefail

# "-" stands for none, as Render asks for a value
GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID:-}"

FRONTEND_REPO="${FRONTEND_REPO:-https://github.com/shreyakush03/devMeet_frontend.git}"
FRONTEND_BRANCH="${FRONTEND_BRANCH:-main}"

npm ci --omit=dev

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
git clone --quiet --depth 1 --branch "$FRONTEND_BRANCH" "$FRONTEND_REPO" "$work/site"
(
    cd "$work/site"
    # the build tools are dev dependencies, which NODE_ENV=production would leave out
    npm ci --include=dev
    VITE_BACKEND_API_URL=/api VITE_GOOGLE_CLIENT_ID="${GOOGLE_CLIENT_ID#-}" npm run build
)
rm -rf frontend-build
mv "$work/site/dist" frontend-build
