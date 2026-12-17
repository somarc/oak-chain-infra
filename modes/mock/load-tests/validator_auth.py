"""The validator API token, read the way the launchers keep it (validators/lifecycle/lib/validator-auth.sh,
src/validator-auth.mjs): OAK_VALIDATOR_AUTH_TOKEN, else the token file (OAK_VALIDATOR_AUTH_TOKEN_FILE, default
~/.config/oak-chain/validator-auth-token). Validators expect the token itself as the Authorization header and
answer 401 without it on every route but GET /health and /health/local."""
import os
import urllib.request


def validator_auth_token():
    """The token, or '' when there is none (a cluster launched without a token)."""
    token = os.environ.get("OAK_VALIDATOR_AUTH_TOKEN", "").strip()
    if token:
        return token
    path = os.environ.get("OAK_VALIDATOR_AUTH_TOKEN_FILE") or os.path.join(
        os.environ.get("HOME") or os.path.expanduser("~"), ".config", "oak-chain", "validator-auth-token")
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def validator_request(url, token=None):
    """A GET request for a validator URL carrying the token when there is one."""
    token = validator_auth_token() if token is None else token
    return urllib.request.Request(url, headers={"Authorization": token} if token else {})
