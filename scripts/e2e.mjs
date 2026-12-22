// npm run test:e2e -> prueba de extremo a extremo contra Neon (Postgres + Auth + Data API).
// Crea 3 usuarios temporales (farmacia, repartidor, sin rol), comprueba los permisos y lo borra todo al final.
import pg from "pg";
import { loadEnv, need, pgUrl } from "./env.mjs";

const env = loadEnv();
need(env, "DATABASE_URL", "NEON_AUTH_BASE_URL", "NEON_DATA_API_URL");
const AUTH = env.NEON_AUTH_BASE_URL.replace(/\/$/, "");
const API = env.NEON_DATA_API_URL.replace(/\/$/, "");
const ORIGIN = process.env.E2E_ORIGIN || "http://localhost:5173";
const RUN = Date.now().toString(36);
const DOMINIO = "partes.premierpigs.com";
const REP = `E2E Repartidor ${RUN}`;
const OTRO = `E2E Otro ${RUN}`;

let ok = 0, fail = 0;
const check = (cond, msg, extra = "") => { if (cond) { ok++; console.log("  ✔", msg); } else { fail++; console.log("  ✘", msg, extra); } };

const db = new pg.Client({ connectionString: pgUrl(env.DATABASE_URL) });

// ---- Auth (Managed Better Auth) por HTTP ----
async function signUp(usuario) {
  const email = `e2e-${usuario}-${RUN}@${DOMINIO}`, password = `Prueba-${RUN}-x9`;
  const r = await fetch(`${AUTH}/sign-up/email`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password, name: usuario })
  });
  const body = await r.text();
  if (!r.ok) throw new Error(`sign-up ${usuario}: HTTP ${r.status} ${body.slice(0, 300)}`);
  const user = JSON.parse(body).user;
  let jwt = r.headers.get("set-auth-jwt");
  const cookie = (r.headers.getSetCookie?.() || []).map(c => c.split(";")[0]).join("; ");
  if (!jwt) {
    if (!cookie) throw new Error(`sign-up ${usuario}: sin sesión. ¿Está activada la verificación de email en Neon Auth?`);
    const s = await fetch(`${AUTH}/get-session`, { headers: { Cookie: cookie, Origin: ORIGIN } });
    jwt = s.headers.get("set-auth-jwt");
    if (!jwt) throw new Error(`get-session ${usuario}: no devuelve JWT (HTTP ${s.status})`);
  }
  return { id: user.id, email, jwt };
}

// ---- Data API (PostgREST) con el JWT del usuario ----
async function api(jwt, method, path, body) {
  const headers = { "Content-Type": "application/json", Prefer: "return=representation" };
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  const r = await fetch(`${API}/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
}

const creados = [];
let conectado = false;
try {
  console.log("1. Postgres (DATABASE_URL)");
  await db.connect(); conectado = true;
  const v = await db.query("select version() as v, (select count(*) from pg_class where relname in ('perfiles','viajes','tareas') and relnamespace='public'::regnamespace)::int as tablas");
  check(true, "conexión: " + v.rows[0].v.split(",")[0]);
  check(v.rows[0].tablas === 3, "tablas perfiles/viajes/tareas creadas", "-> ejecuta npm run db:setup");

  console.log("2. Neon Auth (NEON_AUTH_BASE_URL)");
  const farm = await signUp("farmacia"); creados.push(farm);
  const rep = await signUp("repartidor"); creados.push(rep);
  const intruso = await signUp("sinrol"); creados.push(intruso);
  check(farm.jwt && rep.jwt && intruso.jwt, "alta de 3 usuarios y obtención de JWT");
  await db.query(`insert into public.perfiles(id, usuario, nombre, rol) values ($1,$2,'E2E Farmacia','farmacia'), ($3,$4,$5,'repartidor')`,
    [String(farm.id), `e2e-farmacia-${RUN}`, String(rep.id), `e2e-rep-${RUN}`, REP]);

  console.log("3. Data API (NEON_DATA_API_URL) + permisos RLS");
  // La primera lectura justo tras crear el perfil puede llegar con retraso: se reintenta hasta 10 s
  let p;
  for (let i = 0; i < 10; i++) {
    p = await api(rep.jwt, "GET", `perfiles?select=usuario,rol&id=eq.${encodeURIComponent(rep.id)}`);
    if (p.data?.[0]) { if (i) console.log(`    (ha tardado ${i} s en aparecer)`); break; }
    await new Promise(r => setTimeout(r, 1000));
  }
  check(p.status === 200 && p.data?.[0]?.rol === "repartidor", "el repartidor lee su perfil (como hace la app al entrar)", p.text.slice(0, 200));
  const pi = await api(intruso.jwt, "GET", "perfiles?select=usuario");
  check(pi.status === 200 && Array.isArray(pi.data) && pi.data.length === 0, "usuario sin rol no ve ningún perfil", pi.text.slice(0, 200));

  const nv = await api(farm.jwt, "POST", "viajes", { repartidor: REP, origen: "Fábrica Alamús",
    destinos: [{ lugar: "Granja E2E", articulos: "vacunas", hora_descarga: "" }], asignado_por: "E2E Farmacia" });
  const viaje = nv.data?.[0];
  check(nv.status === 201 && viaje?.id, "farmacia asigna un viaje", nv.text.slice(0, 200));

  const u = await api(rep.jwt, "PATCH", `viajes?id=eq.${viaje?.id}`, { hora_carga: "08:15" });
  check(u.status === 200 && u.data?.[0]?.hora_carga === "08:15", "repartidor apunta hora de carga", u.text.slice(0, 200));

  const t = await api(rep.jwt, "POST", "tareas", { repartidor: REP, descripcion: "Limpiar furgoneta", mandado_por: "Javi", hora_inicio: "12:00" });
  check(t.status === 201, "repartidor registra otra tarea", t.text.slice(0, 200));

  const re = await api(rep.jwt, "PATCH", `viajes?id=eq.${viaje?.id}`, { repartidor: "Otro" });
  check(re.status >= 400, "repartidor NO puede reasignar el viaje a otro", `HTTP ${re.status}`);

  const del = await api(rep.jwt, "DELETE", `viajes?id=eq.${viaje?.id}`);
  check(del.status < 300 && Array.isArray(del.data) && del.data.length === 0, "repartidor NO puede borrar un viaje asignado por farmacia", del.text.slice(0, 200));

  const ver = await api(intruso.jwt, "GET", "viajes?select=id");
  check(ver.status === 200 && Array.isArray(ver.data) && ver.data.length === 0, "usuario sin rol no ve ningún viaje", ver.text.slice(0, 200));

  const anon = await api(null, "GET", "viajes?select=id");
  check(anon.status >= 400 || (Array.isArray(anon.data) && anon.data.length === 0), "sin sesión no hay acceso", `HTTP ${anon.status}`);

  const lee = await api(farm.jwt, "GET", `viajes?select=hora_carga&id=eq.${viaje?.id}`);
  check(lee.data?.[0]?.hora_carga === "08:15", "farmacia ve la hora de carga que puso el repartidor");

  console.log("4. Archivos adjuntos (tabla adjuntos)");
  const pequeno = Buffer.from("%PDF-1.4 prueba de adjunto").toString("base64");
  const a1 = await api(farm.jwt, "POST", "adjuntos?select=id", { viaje_id: viaje?.id, destino: 0, nombre: "albaran.pdf", tipo: "application/pdf", tamano: 26, datos: pequeno, subido_por: "E2E Farmacia" });
  check(a1.status === 201 && a1.data?.[0]?.id, "farmacia adjunta un archivo al viaje", a1.text.slice(0, 200) + (a1.status === 404 ? " -> ejecuta: neon data-api refresh-schema" : ""));
  const grandeBytes = 2_600_000;
  const grande = Buffer.alloc(grandeBytes, 7).toString("base64");
  const a2 = await api(farm.jwt, "POST", "adjuntos?select=id", { viaje_id: viaje?.id, destino: 0, nombre: "foto.jpg", tipo: "image/jpeg", tamano: grandeBytes, datos: grande, subido_por: "E2E Farmacia" });
  check(a2.status === 201, `se puede subir un archivo de ${(grandeBytes / 1048576).toFixed(1)} MB`, `HTTP ${a2.status} ${a2.text.slice(0, 200)}`);
  const lista = await api(rep.jwt, "GET", `adjuntos?select=id,nombre,tamano&viaje_id=eq.${viaje?.id}`);
  check(lista.status === 200 && lista.data?.length === (a2.status === 201 ? 2 : 1), "el repartidor ve los archivos de su viaje", lista.text.slice(0, 200));
  const baja = await api(rep.jwt, "GET", `adjuntos?select=datos&id=eq.${a1.data?.[0]?.id}`);
  check(baja.data?.[0]?.datos === pequeno, "el repartidor descarga el archivo intacto");
  const borraRep = await api(rep.jwt, "DELETE", `adjuntos?id=eq.${a1.data?.[0]?.id}`);
  check(Array.isArray(borraRep.data) && borraRep.data.length === 0, "el repartidor NO puede borrar un archivo de farmacia", borraRep.text.slice(0, 200));
  const fd = await api(rep.jwt, "POST", "adjuntos?select=id", { viaje_id: viaje?.id, destino: 0, nombre: "descarga.jpg", tipo: "image/jpeg", tamano: 3, datos: "QUJD", subido_por: REP });
  check(fd.status === 201, "el repartidor añade una foto a un sitio de descarga de su viaje", `HTTP ${fd.status} ${fd.text.slice(0, 200)}`);
  const viajeOtro = await api(farm.jwt, "POST", "viajes?select=id", { repartidor: OTRO, origen: "Fábrica Alamús", destinos: [{ lugar: "Granja X" }], asignado_por: "E2E Farmacia" });
  const fo = await api(rep.jwt, "POST", "adjuntos?select=id", { viaje_id: viajeOtro.data?.[0]?.id, destino: 0, nombre: "x.jpg", tipo: "image/jpeg", tamano: 3, datos: "QUJD", subido_por: REP });
  check(fo.status >= 400, "el repartidor NO puede añadir fotos al viaje de otro", `HTTP ${fo.status}`);
  const verAdj = await api(intruso.jwt, "GET", "adjuntos?select=id");
  check(verAdj.status === 200 && Array.isArray(verAdj.data) && verAdj.data.length === 0, "usuario sin rol no ve ningún archivo", verAdj.text.slice(0, 200));

  console.log("5. Qué se ha hecho y fotos en las tareas");
  const tarea = t.data?.[0];
  const n = await api(rep.jwt, "PATCH", `tareas?id=eq.${tarea?.id}&select=notas`, { notas: "Limpiado parking y entrada; falta silos" });
  check(n.status === 200 && n.data?.[0]?.notas?.startsWith("Limpiado"), "el repartidor escribe qué ha hecho", n.text.slice(0, 200) + (/notas/.test(n.text) && n.status >= 400 ? " -> ejecuta npm run db:setup y neon data-api refresh-schema" : ""));
  const f1 = await api(rep.jwt, "POST", "adjuntos?select=id", { tarea_id: tarea?.id, nombre: "parking.jpg", tipo: "image/jpeg", tamano: 3, datos: "QUJD", subido_por: REP });
  check(f1.status === 201, "el repartidor añade una foto a su tarea", `HTTP ${f1.status} ${f1.text.slice(0, 200)}`);
  const otra = await api(farm.jwt, "POST", "tareas?select=id", { repartidor: OTRO, descripcion: "Tarea de otro", mandado_por: "E2E Farmacia" });
  const f2 = await api(rep.jwt, "POST", "adjuntos?select=id", { tarea_id: otra.data?.[0]?.id, nombre: "x.jpg", tipo: "image/jpeg", tamano: 3, datos: "QUJD", subido_por: REP });
  check(f2.status >= 400, "el repartidor NO puede añadir fotos a la tarea de otro", `HTTP ${f2.status}`);
  const vf = await api(farm.jwt, "GET", `tareas?select=notas&id=eq.${tarea?.id}`);
  const vfa = await api(farm.jwt, "GET", `adjuntos?select=id&tarea_id=eq.${tarea?.id}`);
  check(vf.data?.[0]?.notas?.startsWith("Limpiado") && vfa.data?.length === 1, "farmacia/Javi ven lo hecho y la foto", vf.text.slice(0, 120) + " " + vfa.text.slice(0, 120));
  const qf = await api(rep.jwt, "DELETE", `adjuntos?id=eq.${f1.data?.[0]?.id}&select=id`);
  check(qf.status < 300 && qf.data?.length === 1, "el repartidor puede quitar su propia foto", qf.text.slice(0, 200));
} catch (e) {
  fail++; console.log("  ✘ ERROR:", e.message);
} finally {
  // Limpieza
  try {
    if (conectado) {
      await db.query("delete from public.viajes where repartidor = $1 or repartidor = $2", [REP, OTRO]);
      await db.query("delete from public.tareas where repartidor = $1 or repartidor = $2", [REP, OTRO]);
      await db.query("delete from public.perfiles where usuario like $1", [`e2e-%-${RUN}`]);
      try { await db.query(`delete from neon_auth."user" where email like $1`, [`e2e-%-${RUN}@${DOMINIO}`]); }
      catch (e) { console.log("  (aviso) no se pudieron borrar los usuarios de prueba de Neon Auth:", e.message); }
      await db.end();
    }
  } catch (e) { console.log("  (aviso) limpieza incompleta:", e.message); }
  console.log(`\nResultado: ${ok} correctas, ${fail} fallidas`);
  process.exit(fail ? 1 : 0);
}
