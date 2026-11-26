const LUME_SYNC = "https://lume.objchen.cn/_sync";
const ACCOUNT_SUFFIX = "@accounts.lume.objchen.cn";

export function usesLumeAccounts(syncHost?: string) {
  return syncHost?.replace(/\/+$/, "") === LUME_SYNC;
}

export function lumeUsername(value: string) {
  const username = value.trim().toLowerCase();
  return username.endsWith(ACCOUNT_SUFFIX)
    ? username.slice(0, -ACCOUNT_SUFFIX.length)
    : username;
}

export function validLumeUsername(username: string) {
  return /^[a-z0-9][a-z0-9_-]{2,31}$/.test(lumeUsername(username));
}

export function lumeAccountAddress(value: string) {
  const username = lumeUsername(value);
  if (!validLumeUsername(username)) {
    throw new Error("Invalid Lume username.");
  }
  return `${username}${ACCOUNT_SUFFIX}`;
}
