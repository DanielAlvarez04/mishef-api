/**
 * Arranca la API con la configuración de subdominios locales.
 *
 * La cookie de sesión se emite para `.mishef.localhost` y el frontend se
 * sirve en `app.mishef.localhost` / `<slug>.mishef.localhost`. El `.env`
 * normal no se modifica.
 *
 * Uso:
 *   npm run start:dev:tenants
 *   API_PORT=3002 WEB_PORT=3101 npm run start:dev:tenants
 *
 * El frontend debe arrancarse con `PORT=3101 API_PORT=3002 npm run dev:tenants`.
 */
import { spawn } from "node:child_process"

const apiPort = process.env.API_PORT?.trim() || process.env.PORT?.trim() || "3001"
const webPort = process.env.WEB_PORT?.trim() || "3000"
const baseDomain = "mishef.localhost"

const env = {
  ...process.env,
  PORT: apiPort,
  COOKIE_DOMAIN: `.${baseDomain}`,
  WEB_ORIGIN: `http://app.${baseDomain}:${webPort}`,
  TENANT_DOMAIN: baseDomain,
}

console.log(`[api:tenants] API:        http://api.${baseDomain}:${apiPort}/v1`)
console.log(`[api:tenants] WEB_ORIGIN: ${env.WEB_ORIGIN}`)
console.log(`[api:tenants] cookies:    ${env.COOKIE_DOMAIN}`)

const child = spawn("npx", ["nest", "start", "--watch", "--port", apiPort], {
  stdio: "inherit",
  env,
  shell: process.platform === "win32",
})

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    child.kill(signal)
  })
}
