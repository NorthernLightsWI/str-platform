// Guard for scripts that write to Seam. Only a key from the environment is used, never the key
// stored in the database (that one is the production workspace), and the key's workspace must
// say it is a Sandbox before anything else is sent. Nothing here prints or returns a key.

export const SEAM_ENDPOINT = "https://connect.getseam.com"

export class SandboxRefusal extends Error {}

/** SEAM_SANDBOX_API_KEY first, then SEAM_API_KEY. No fallback to app_settings. */
export function sandboxKeyFromEnv(env: Record<string, string | undefined> = process.env): string {
  const key = (env.SEAM_SANDBOX_API_KEY ?? "").trim() || (env.SEAM_API_KEY ?? "").trim()
  if (!key) {
    throw new SandboxRefusal(
      "No Seam key in the environment. Set SEAM_SANDBOX_API_KEY (or SEAM_API_KEY) to a Sandbox workspace key. " +
      "The key saved in the app is never used by this script.",
    )
  }
  return key
}

export type SandboxWorkspace = { workspace_id: string; name: string }

/**
 * Read-only: GET /workspaces/get. Refuses unless the workspace reports is_sandbox === true.
 * Fails closed: an error, an unreadable answer or a missing flag is a refusal.
 */
export async function assertSandboxWorkspace(
  key: string,
  fetcher: typeof fetch = fetch,
): Promise<SandboxWorkspace> {
  let body: any
  try {
    const res = await fetcher(`${SEAM_ENDPOINT}/workspaces/get`, {
      method : "GET",
      headers: { Authorization: `Bearer ${key}` },
    })
    if (!res.ok) throw new SandboxRefusal(`Seam answered ${res.status} when asked which workspace the key belongs to.`)
    body = await res.json()
  } catch (err) {
    if (err instanceof SandboxRefusal) throw err
    throw new SandboxRefusal("Could not confirm the key's Seam workspace (request failed).")
  }
  const ws = body?.workspace
  if (!ws || typeof ws !== "object") throw new SandboxRefusal("Seam did not say which workspace the key belongs to.")
  if (ws.is_sandbox !== true) {
    throw new SandboxRefusal(`The key belongs to "${String(ws.name ?? "unknown")}", which is not a Sandbox workspace. Refusing to run against production.`)
  }
  return { workspace_id: String(ws.workspace_id ?? ""), name: String(ws.name ?? "") }
}

/**
 * A printable one-line description of an error with every occurrence of the key removed.
 * SDK errors carry the request (and its Authorization header), so the object itself is never printed.
 */
export function describeError(err: unknown, key: string): string {
  const e = err as any
  const status = e?.response?.status ?? e?.statusCode ?? e?.status
  const text = [e?.name, e?.message ?? String(err), status ? `(status ${status})` : ""].filter(Boolean).join(" ")
  return key ? text.split(key).join("<key>") : text
}

/** Environment key → confirmed Sandbox. Throws SandboxRefusal otherwise. */
export async function requireSandboxKey(
  env: Record<string, string | undefined> = process.env,
  fetcher: typeof fetch = fetch,
): Promise<{ key: string; workspace: SandboxWorkspace }> {
  const key = sandboxKeyFromEnv(env)
  const workspace = await assertSandboxWorkspace(key, fetcher)
  return { key, workspace }
}
