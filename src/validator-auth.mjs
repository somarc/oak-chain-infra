// The validator API token, read the way the launchers keep it (modes/mock/validators/lifecycle/lib/validator-auth.sh):
// OAK_VALIDATOR_AUTH_TOKEN, else the token file (OAK_VALIDATOR_AUTH_TOKEN_FILE, default
// ~/.config/oak-chain/validator-auth-token). Validators expect the token itself as the Authorization header.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function validatorAuthTokenFile(env = process.env) {
  return env.OAK_VALIDATOR_AUTH_TOKEN_FILE || path.join(env.HOME || os.homedir(), '.config', 'oak-chain', 'validator-auth-token');
}

/** The token, or '' when there is none (a cluster launched without a token). */
export function validatorAuthToken(env = process.env) {
  if (env.OAK_VALIDATOR_AUTH_TOKEN?.trim()) return env.OAK_VALIDATOR_AUTH_TOKEN.trim();
  try {
    return readFileSync(validatorAuthTokenFile(env), 'utf8').trim();
  } catch (_error) {
    return '';
  }
}
