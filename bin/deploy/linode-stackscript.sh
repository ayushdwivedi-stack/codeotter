#!/bin/bash
# CodeOtter StackScript for Akamai/Linode.
# <UDF name="domain" label="Domain with an A record pointing at this Linode. Blank uses the Linode's own hostname." default="" example="review.example.com" />
# <UDF name="gh_token_password" label="GitHub token (optional, can be set in the app)" default="" />
# <UDF name="llm_api_key_password" label="Language model API key (optional, can be set in the app)" default="" />
set -euo pipefail
domain="${DOMAIN:-}"
if [ -z "$domain" ]; then
  ip="$(curl -4fsS --max-time 10 --retry 5 --retry-connrefused https://checkip.amazonaws.com | tr -d '[:space:]')"
  domain="${ip//./-}.ip.linodeusercontent.com"
fi
curl -fsSL https://raw.githubusercontent.com/dharmeshgurnani/CodeOtter/main/bin/install.sh \
  | CODEOTTER_DOMAIN="$domain" GH_TOKEN="${GH_TOKEN_PASSWORD:-}" LLM_API_KEY="${LLM_API_KEY_PASSWORD:-}" bash
