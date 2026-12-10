export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required; copy .env.example to .env and fill it in`);
  return value;
}

export const ARCHIL_API_KEY = requireEnv("ARCHIL_API_KEY");
export const ARCHIL_REGION = requireEnv("ARCHIL_REGION");
export const ARCHIL_DISK_ID = requireEnv("ARCHIL_DISK_ID");
