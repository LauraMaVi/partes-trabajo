-- =====================================================================
-- PARTES DE REPARTO · Premier Pigs  —  Base de datos en Neon
-- Requisitos previos en Neon Console: Auth activado y Data API activado.
-- Ejecutar UNA VEZ en Neon Console > SQL Editor (se puede repetir sin problema).
-- =====================================================================

-- Perfiles: qué persona es cada usuario y qué rol tiene
--   admin      -> ve y hace todo
--   farmacia   -> asigna viajes, ve y edita todos los partes
--   consulta   -> solo ve los partes (Javi)
--   repartidor -> rellena su propio parte (Victor, Cristian)
create table if not exists public.perfiles (
  id       text primary key,            -- id del usuario de Neon Auth
  usuario  text unique not null,
  nombre   text not null,
  rol      text not null check (rol in ('admin','farmacia','consulta','repartidor'))
);

create table if not exists public.viajes (
  id            uuid primary key default gen_random_uuid(),
  fecha         date not null default current_date,
  repartidor    text not null,
  origen        text not null,
  hora_carga    text not null default '',
  destinos      jsonb not null default '[]'::jsonb,  -- [{lugar, articulos, hora_descarga}]
  notas         text not null default '',
  asignado_por  text not null,
  creado        timestamptz not null default now()
);

create table if not exists public.tareas (
  id           uuid primary key default gen_random_uuid(),
  fecha        date not null default current_date,
  repartidor   text not null,
  descripcion  text not null,
  mandado_por  text not null default '',
  hora_inicio  text not null default '',
  hora_fin     text not null default '',
  creado       timestamptz not null default now()
);

-- "Qué se ha hecho": lo rellena el repartidor al acabar la tarea
alter table public.tareas add column if not exists notas text not null default '';

create index if not exists viajes_fecha_idx on public.viajes (fecha);
create index if not exists tareas_fecha_idx on public.tareas (fecha);

-- Funciones de ayuda (leen el usuario conectado del token de Neon Auth)
create or replace function public.mi_rol() returns text
language sql stable security definer set search_path = public as
$$ select rol from public.perfiles where id = auth.user_id() $$;

create or replace function public.mi_nombre() returns text
language sql stable security definer set search_path = public as
$$ select nombre from public.perfiles where id = auth.user_id() $$;

-- La app la llama al entrar para saber quién eres
create or replace function public.mi_perfil() returns setof public.perfiles
language sql stable security definer set search_path = public as
$$ select * from public.perfiles where id = auth.user_id() $$;

-- Permisos de tabla para usuarios con sesión iniciada (nadie sin sesión)
grant usage on schema public to authenticated;
grant select on public.perfiles to authenticated;
grant select, insert, update, delete on public.viajes, public.tareas to authenticated;
grant execute on function public.mi_rol(), public.mi_nombre(), public.mi_perfil() to authenticated;
do $$ begin
  revoke all on public.perfiles, public.viajes, public.tareas from anonymous;
exception when undefined_object then null; end $$;

-- Seguridad por filas
alter table public.perfiles enable row level security;
alter table public.viajes   enable row level security;
alter table public.tareas   enable row level security;

-- Solo ven perfiles quienes tienen perfil asignado
drop policy if exists "leer perfiles" on public.perfiles;
create policy "leer perfiles" on public.perfiles
  for select to authenticated using (public.mi_rol() is not null);

-- VIAJES
drop policy if exists "leer viajes"   on public.viajes;
drop policy if exists "crear viajes"  on public.viajes;
drop policy if exists "editar viajes" on public.viajes;
drop policy if exists "borrar viajes" on public.viajes;

create policy "leer viajes" on public.viajes
  for select to authenticated using (public.mi_rol() is not null);

create policy "crear viajes" on public.viajes
  for insert to authenticated with check (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre() and asignado_por = public.mi_nombre())
  );

create policy "editar viajes" on public.viajes
  for update to authenticated
  using (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  )
  with check (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  );

-- Un repartidor solo puede borrar los viajes que ha añadido él mismo
create policy "borrar viajes" on public.viajes
  for delete to authenticated using (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre() and asignado_por = public.mi_nombre())
  );

-- TAREAS
drop policy if exists "leer tareas"   on public.tareas;
drop policy if exists "crear tareas"  on public.tareas;
drop policy if exists "editar tareas" on public.tareas;
drop policy if exists "borrar tareas" on public.tareas;

create policy "leer tareas" on public.tareas
  for select to authenticated using (public.mi_rol() is not null);

create policy "crear tareas" on public.tareas
  for insert to authenticated with check (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  );

create policy "editar tareas" on public.tareas
  for update to authenticated
  using (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  )
  with check (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  );

create policy "borrar tareas" on public.tareas
  for delete to authenticated using (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and repartidor = public.mi_nombre())
  );

-- =====================================================================
-- ADJUNTOS: archivos de los artículos de cada sitio de descarga de un viaje
-- (se guardan en la base de datos en base64; máx. 5 MB por archivo)
-- =====================================================================
create table if not exists public.adjuntos (
  id          uuid primary key default gen_random_uuid(),
  viaje_id    uuid not null references public.viajes(id) on delete cascade,
  destino     int  not null default 0,          -- posición del sitio de descarga en el viaje (0, 1, 2…)
  nombre      text not null,
  tipo        text not null default 'application/octet-stream',
  tamano      int  not null default 0,          -- bytes del archivo original
  datos       text not null,                    -- contenido en base64
  subido_por  text not null default '',
  creado      timestamptz not null default now(),
  constraint adjuntos_tamano check (length(datos) <= 7000000)
);
create index if not exists adjuntos_viaje_idx on public.adjuntos (viaje_id);

-- Los adjuntos pueden ser de un viaje o de una tarea (fotos de lo hecho)
alter table public.adjuntos alter column viaje_id drop not null;
alter table public.adjuntos add column if not exists tarea_id uuid references public.tareas(id) on delete cascade;
create index if not exists adjuntos_tarea_idx on public.adjuntos (tarea_id);
do $$ begin
  alter table public.adjuntos add constraint adjuntos_de_viaje_o_tarea check ((viaje_id is null) <> (tarea_id is null));
exception when duplicate_object then null; end $$;

grant select, insert, update, delete on public.adjuntos to authenticated;
do $$ begin
  revoke all on public.adjuntos from anonymous;
exception when undefined_object then null; end $$;
alter table public.adjuntos enable row level security;

drop policy if exists "leer adjuntos"   on public.adjuntos;
drop policy if exists "crear adjuntos"  on public.adjuntos;
drop policy if exists "editar adjuntos" on public.adjuntos;
drop policy if exists "borrar adjuntos" on public.adjuntos;

create policy "leer adjuntos" on public.adjuntos
  for select to authenticated using (public.mi_rol() is not null);

-- Farmacia/Javi/admin adjuntan a cualquier viaje o tarea; un repartidor solo a los suyos
create policy "crear adjuntos" on public.adjuntos
  for insert to authenticated with check (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor'
        and subido_por = public.mi_nombre()
        and (exists (select 1 from public.viajes v where v.id = viaje_id and v.repartidor = public.mi_nombre())
          or exists (select 1 from public.tareas t where t.id = tarea_id and t.repartidor = public.mi_nombre())))
  );

-- Solo se cambia la posición (al editar el viaje): farmacia/Javi/admin
create policy "editar adjuntos" on public.adjuntos
  for update to authenticated
  using (public.mi_rol() in ('admin','farmacia'))
  with check (public.mi_rol() in ('admin','farmacia'));

create policy "borrar adjuntos" on public.adjuntos
  for delete to authenticated using (
    public.mi_rol() in ('admin','farmacia')
    or (public.mi_rol() = 'repartidor' and subido_por = public.mi_nombre())
  );
