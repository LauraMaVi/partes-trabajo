// npm run usuarios -> crea los usuarios, les asigna rol y muestra la lista.
// Contraseñas aleatorias cortas (4 letras + 4 números). Con --nombre: nombre + "2026" (menos seguro).
// Ejemplo para añadir a alguien: npm run usuarios -- pedro
// Con rol y contraseña concretos:  npm run usuarios -- prueba:repartidor:Contraseña123
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { loadEnv, need, pgUrl } from "./env.mjs";

const env = loadEnv();
need(env, "DATABASE_URL", "NEON_AUTH_BASE_URL");
const AUTH = env.NEON_AUTH_BASE_URL.replace(/\/$/, "");
const ORIGIN = process.env.ORIGIN || "http://localhost:5173";
const dominio = (readFileSync("config.js", "utf8").match(/DOMINIO_USUARIOS:\s*"([^"]+)"/) || [])[1] || "partes.premierpigs.com";

const args = process.argv.slice(2);
const ALEATORIA = !args.includes("--nombre");
const nombres = args.filter(a => !a.startsWith("--"));
const ROLES_OK = ["admin", "farmacia", "consulta", "repartidor"];
const pedidos = (nombres.length ? nombres : ["laura", "farmacia", "javi", "victor", "cristian"]).map(a => {
  const [usuario, rol = "", pass = ""] = a.split(":");
  if (rol && !ROLES_OK.includes(rol)) { console.error(`Rol no válido "${rol}". Usa: ${ROLES_OK.join(", ")}`); process.exit(1); }
  if (pass && pass.length < 8) { console.error(`La contraseña de ${usuario} debe tener al menos 8 caracteres.`); process.exit(1); }
  return { usuario: usuario.toLowerCase(), rol, pass };
});
const USUARIOS = pedidos.map(p => p.usuario);

// Contraseña corta y fácil de dictar: 4 letras + 4 números (sin letras confusas), p. ej. "kxmt4829"
function contrasena() {
  const L = "abcdefghjkmnpqrstuvwxyz", N = "23456789";
  let s = ""; for (let i = 0; i < 4; i++) s += L[randomInt(L.length)];
  for (let i = 0; i < 4; i++) s += N[randomInt(N.length)];
  return s;
}

const resultado = [];
const creados = {};
for (const { usuario, pass } of pedidos) {
  const password = pass || (ALEATORIA ? contrasena() : `${usuario}2026`);
  const r = await fetch(`${AUTH}/sign-up/email`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email: `${usuario}@${dominio}`, password, name: usuario })
  });
  const txt = await r.text();
  if (r.ok) { resultado.push({ usuario, contraseña: password, estado: "creado" }); try { creados[usuario] = JSON.parse(txt).user?.id; } catch {} }
  else if (/exist/i.test(txt)) resultado.push({ usuario, contraseña: "(ya existía, no se cambia)", estado: "ya existía" });
  else resultado.push({ usuario, contraseña: "-", estado: `ERROR ${r.status}: ${txt.slice(0, 120)}` });
}

// Asignar roles (sql/2_asignar_roles.sql)
const db = new pg.Client({ connectionString: pgUrl(env.DATABASE_URL) });
await db.connect();
let roles = [];
try {
  // Usuarios pedidos con rol explícito (usuario:rol)
  for (const { usuario, rol } of pedidos.filter(p => p.rol)) {
    const nombre = usuario.charAt(0).toUpperCase() + usuario.slice(1);
    await db.query(`insert into public.perfiles (id, usuario, nombre, rol)
      select u.id::text, $1, $2, $3 from neon_auth."user" u where lower(u.email) = $4
      on conflict (id) do update set usuario = excluded.usuario, nombre = excluded.nombre, rol = excluded.rol`,
      [usuario, nombre, rol, `${usuario}@${dominio}`]);
  }
  const res = await db.query(readFileSync("sql/2_asignar_roles.sql", "utf8") + "\n;select usuario, nombre, rol from public.perfiles order by rol, nombre;");
  roles = (Array.isArray(res) ? res[res.length - 1] : res).rows;
} finally { await db.end(); }
const rolDe = Object.fromEntries(roles.map(r => [r.usuario, r.rol]));

console.log("\nUSUARIOS DE PARTES DE REPARTO  (apunta las contraseñas nuevas: no se pueden volver a ver)\n");
console.table(resultado.map(x => ({ ...x, rol: rolDe[x.usuario] || "SIN ROL" })));
if (resultado.some(x => x.estado.startsWith("ERROR"))) process.exitCode = 1;
