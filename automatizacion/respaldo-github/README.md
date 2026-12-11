# Respaldos del POS Repuestos

Repositorio **privado**. Todas las noches, GitHub saca una copia completa de la base del POS en Supabase y la guarda en la rama **`respaldos`**: una carpeta por día, con los últimos 30 días.

Cada carpeta (`AAAA-MM-DD/`) trae:

| Archivo | Qué es |
|---|---|
| `public.dump` | Todo el POS: productos, stock, ventas, pagos, cajas, pedidos al mayor y configuración. |
| `auth_users.sql.gz` | Los usuarios, con sus correos y contraseñas cifradas. |
| `contenido.txt` | La lista de lo que trae el respaldo, para revisarlo. |

## Configuración (una sola vez)

1. Crea este repositorio como **Private** y sube la carpeta `.github/workflows/respaldo.yml`.
2. En Supabase → **Connect** → **Session pooler**, copia la cadena de conexión y cambia `[YOUR-PASSWORD]` por la contraseña de la base. Si no la recuerdas, cámbiala en Project Settings → Database.
3. En GitHub → **Settings → Secrets and variables → Actions → New repository secret**:
   - `SUPABASE_DB_URL`: la cadena del paso 2.
   - `TELEGRAM_TOKEN` y `TELEGRAM_CHAT`: los mismos del bot de alertas. Son opcionales y sirven para avisar si un respaldo falla.
4. **Actions → Respaldo diario POS → Run workflow** para probarlo. Debe salir en verde, y aparece la rama `respaldos`.

Después corre solo todos los días a las 4:00 a. m., hora de Venezuela. Si falla, GitHub manda un correo y, si configuraste Telegram, también llega un aviso al grupo.

## Cómo restaurar (solo si se perdió la base)

Necesitas un computador con PostgreSQL 17 instalado (`pg_restore` y `psql`).

1. Crea un proyecto nuevo en Supabase, o usa el mismo si solo se dañaron los datos.
2. En el SQL Editor, activa las extensiones:
   ```sql
   create extension if not exists pg_net with schema extensions;
   create extension if not exists pg_cron;
   ```
3. Descarga la carpeta del día que quieres recuperar, desde la rama `respaldos`.
4. Restaura los usuarios y luego el POS, usando la cadena *Session pooler* del proyecto:
   ```bash
   gunzip -c auth_users.sql.gz | psql "CADENA_DE_CONEXION"
   pg_restore --no-owner --no-privileges -d "CADENA_DE_CONEXION" public.dump
   ```
   El aviso `schema "public" already exists` es normal.
5. Vuelve a correr `008_alertas_telegram.sql` para reprogramar el resumen diario.
6. Si el proyecto es nuevo, cambia la URL y la clave de Supabase en Cloudflare y vuelve a publicar.
7. En cada PC, ve a **Ajustes → Mantenimiento → Reiniciar este equipo**.
