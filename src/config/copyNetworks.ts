// Server networks that list one real server under many addresses with the same name. Each entry is a part of the full
// server name, compared with regard to case; a name that contains it is counted once per collection (services/copies.ts).
// This is the only place the list comes from: COPY_NETWORKS in the environment, entries separated by ";". Empty = every
// server counts on its own.
export function parseNetworks(value: string | undefined): string[] {
  return (value ?? '').split(';').map((part) => part.trim()).filter((part) => part !== '')
}

export const COPY_NETWORKS = parseNetworks(process.env.COPY_NETWORKS)
