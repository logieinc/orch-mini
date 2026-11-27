# om

Orquestador declarativo mínimo: un `stack.yaml` describe la arquitectura, el CLI renderiza `docker-compose.yaml` + `nginx.conf` + scripts y levanta el stack.

Pensado para stacks chicos donde el orch completo (engine + launcher + profiles + SOPS + k8s + …) es demasiada maquinaria.

## Requisitos

- Node 18+ (Mac / Linux / Windows)
- Docker Desktop o Docker Engine + Compose plugin

## Instalación

`om` se publica en **GitHub Packages** (privado, scoped a `@logieinc`). Necesitás acceso a la org `logieinc` y un Personal Access Token (PAT) con scope `read:packages`.

### Paso 1 — crear un PAT con `read:packages`

1. Ir a **https://github.com/settings/tokens/new** (classic tokens).
2. Marcar el scope **`read:packages`** (más `repo` si vas a clonar repos privados de la org).
3. Generar y copiar el token (empieza con `ghp_…` o `gho_…`).

> Si la cuenta ya tiene PATs creados podés reusar uno que tenga `read:packages`. Para máquinas con `gh` CLI autenticado, alternativamente: `gh auth refresh -h github.com -s read:packages` y después `gh auth token` para leerlo.

### Paso 2 — configurar `~/.npmrc`

Agregar al `~/.npmrc` (sin pisar lo existente):

```bash
printf '\n@logieinc:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=PEGA_TU_PAT_AQUI\n' >> ~/.npmrc
```

El archivo final debería tener algo como:

```
@logieinc:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

### Paso 3 — instalar global

```bash
npm install -g @logieinc/orch-mini
om --version
```

Si tenés instalada la versión vieja del registry público (`orch-mini` sin scope, hasta 0.3.0), desinstalala primero para evitar conflicto:

```bash
npm uninstall -g orch-mini
npm install -g @logieinc/orch-mini
```

### Actualizar a la última versión

```bash
npm install -g @logieinc/orch-mini@latest
om --version
```

### Desinstalar

```bash
npm uninstall -g @logieinc/orch-mini
```

### Troubleshooting

| Error al instalar | Causa | Solución |
|---|---|---|
| `ENEEDAUTH` | Falta el `_authToken` en `~/.npmrc` | Re-verificá paso 2 |
| `404 Not Found` en `npm install` | El PAT no tiene `read:packages` o tu cuenta no tiene acceso a `logieinc` | Crear PAT con scope correcto; pedirle a un admin de `logieinc` que te dé acceso |
| `npm error code E401` | PAT expirado o revocado | Regenerar PAT, actualizar `~/.npmrc` |
| `om: command not found` después del install | El dir global de `npm` no está en `PATH` | `npm config get prefix` te dice dónde fueron a parar los binarios; agregar ese `bin/` al `$PATH` en `~/.zshrc` |

### Para desarrollar el propio `om` (en lugar de instalar)

```bash
git clone git@github.com:logieinc/orch-mini.git
cd orch-mini
npm install
npm link               # registra el comando `om` globalmente apuntando al checkout local
```

Funciona igual en Mac, Linux y Windows — `npm link` crea el wrapper apropiado por OS.

### Para publicar una versión nueva (mantainers)

1. Bumpear `version` en `package.json` siguiendo semver (`0.X.Y → 0.X+1.0` para breaking, `0.X.Y+1` para features/fixes).
2. Asegurarse que `~/.npmrc` tenga un PAT con scope **`write:packages`** (además de `read:packages`):
   ```
   //npm.pkg.github.com/:_authToken=ghp_xxx_con_write:packages
   ```
3. Desde `main` actualizado:
   ```bash
   git checkout main && git pull
   npm publish
   ```
4. El package aparece en https://github.com/logieinc/orch-mini/packages.

## Layout del proyecto

```
mi-app/
├── arch/                       # toda la definición de arquitectura
│   ├── stack.yaml
│   ├── init/                   # archivos auxiliares montados como volúmenes
│   ├── certs/                  # claves públicas .pem (versionables)
│   └── secrets/                # claves privadas .pem (gitignored)
├── repos/                      # gitignored (clones de los repos del stack)
└── .stack/                     # gitignored (output del gen)
```

`om` reconoce `arch/stack.yaml` automáticamente — `repos/` y `.stack/` se anclan al padre. También se puede tener `stack.yaml` en la raíz directamente (sin `arch/`), si el stack es muy simple.

## Flujo end-to-end

```bash
mkdir mi-app && cd mi-app
om init                # crea arch/stack.yaml + arch/{init,certs,secrets}/
om sync                # clone/pull de los repos declarados → repos/
om gen                 # render → .stack/
om up                  # docker compose up -d
om logs api            # seguir logs del service api
om stop                # parar sin remove
om restart api         # reiniciar un service
om down                # tear down completo
```

Sin path explícito, `om` busca el `stack.yaml` más cercano subiendo desde la carpeta actual.

## Inyectar archivos en env vars

Para PEMs, certs, secrets o cualquier archivo cuyo contenido tenga que ir en una env var del container:

```yaml
services:
  api:
    env:
      CHAT_OS_SIGNING_PRIVATE_KEY_PEM: ${file:secrets/chat-os-signing-private.pem}
      CHAT_OS_PUBLIC_KEY_PEM: ${file:certs/chat-os-signing-public.pem}
```

El path es relativo al `stack.yaml`. El contenido se inline al `environment:` del container en tiempo de render.

Si el archivo puede no existir todavía (por ejemplo, una clave que genera una task del mismo stack después del primer `up`), `${file:<path>:-<default>}` usa el default en lugar de fallar, como el `:-` del shell. Solo cubre el archivo inexistente: cualquier otro error de lectura sigue fallando.

```yaml
      API_KEY: ${file:secrets/api-key.txt:-pendiente-semilla}
```

## Crear DBs declarativamente

Para services postgres, listá las DBs lógicas en `databases:`. `om` genera un script SQL idempotente y lo auto-monta en `/docker-entrypoint-initdb.d/`:

```yaml
services:
  chat-os-db:
    image: postgres:16-alpine
    port: 5432
    env:
      POSTGRES_USER: chat_os
      POSTGRES_PASSWORD: chat_os
    databases:
      - chat_os_dev
      - chat_os_implementation_dev
```

**Limitación**: postgres solo ejecuta `/docker-entrypoint-initdb.d/` cuando el data volume está vacío. Si más adelante agregás una DB nueva al stack y el volume ya existe, el script no se va a ejecutar. Para ese caso, usar `kind: oneshot` (ver abajo).

## Init jobs con `kind: oneshot`

Un service `oneshot` corre una vez, termina, y los services que lo necesitan esperan a que termine OK antes de arrancar (vía docker compose `service_completed_successfully`).

Útil para: seeds de DB, migraciones one-shot, crear DBs en un postgres pre-existente, etc.

```yaml
services:
  chat-os-db:
    image: postgres:16-alpine
    ...

  chat-os-db-bootstrap:
    kind: oneshot
    image: postgres:16-alpine
    needs: [chat-os-db]
    command:
      - sh
      - -c
      - |
        until pg_isready -h chat-os-db -U chat_os; do sleep 1; done
        psql -h chat-os-db -U chat_os -d postgres -tc \
          "SELECT 1 FROM pg_database WHERE datname='extra_db'" | grep -q 1 \
          || psql -h chat-os-db -U chat_os -d postgres -c "CREATE DATABASE extra_db"
    env:
      PGPASSWORD: chat_os

  # otros services que dependen de la DB ya bootstrap-eada:
  app:
    image: node:20
    needs: [chat-os-db-bootstrap]   # espera service_completed_successfully
    ...
```

## Debug: `debug_port` y `debug_port_container`

`debug_port` es el puerto **del host** al que te vas a attachear. Por defecto `om`
asume que el proceso no abre ningún inspector por su cuenta, así que hace dos cosas:
publica `debug_port:debug_port` e inyecta `NODE_OPTIONS=--inspect=0.0.0.0:<port>`
para abrirlo.

```yaml
services:
  api:
    image: node:20
    port: 3000
    debug_port: 9229        # host 9229 → container 9229, con --inspect inyectado
```

Eso falla cuando el proceso **ya abre su propio inspector**: o porque el script lo
trae hardcodeado (`ts-node-dev --inspect=0.0.0.0:9229`, `node --inspect`), o porque
un supervisor respawnea hijos que heredan el `NODE_OPTIONS` y terminan peleando el
mismo puerto (`ts-node-dev --respawn`, `nest start --watch`). El síntoma es
`address already in use` apenas arranca.

Para ese caso declarás **`debug_port_container`**: el puerto adentro del container.
Declararlo significa "el proceso se ocupa del inspector", así que `om` solo publica
el mapeo y **no inyecta nada**:

```yaml
services:
  api-virtual:
    image: node:20
    port: 4000
    debug_port: 8211            # host
    debug_port_container: 9229  # container — el que abre `npm run debug`
    command: sh -c "npm install --quiet && npm run debug"
```

También sirve para separar el puerto del host del de adentro cuando el de adentro es
fijo por convención (un `jdwp` en 5005, por ejemplo) pero en el host ya está ocupado
por otro stack.

**Imágenes JVM**: si la imagen es `maven`, `gradle`, `openjdk`, `eclipse-temurin` o
`java`, `om` nunca inyecta `NODE_OPTIONS` (no significa nada para un JVM) y el
`launch.json` sale con `type: java`. El agente jdwp lo ponés vos en el `command`:

```yaml
  mep-api:
    image: maven:3.8.8-eclipse-temurin-8
    port: 4010
    debug_port: 8221
    debug_port_container: 5005
    command: sh -c "mvn spring-boot:run -Dspring-boot.run.jvmArguments='-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5005'"
```

En los tres casos `om vscode` (y todo `om up`) genera la config de attach apuntando
al puerto **del host**.

### Launchers de navegador que levantan su service: `vscode.browser.up`

Con `up: true`, el launch del navegador primero corre `om up <service>` y espera
(hasta 2 minutos) a que la url conteste. Sirve para pantallas que viven en un
container, como un escritorio por noVNC: F5 levanta todo y abre la pantalla.

```yaml
services:
  eclipse:
    vscode:
      browser:
        label: Eclipse
        url: http://localhost:8761/vnc.html?autoconnect=1
        up: true
```

### Procesos que corren en el host: `tasks.<nombre>.vscode`

Una task puede ser un proceso que corre en la máquina, fuera de docker (por
ejemplo, una app de escritorio Java nativa). Si declara `vscode:`, `om vscode`
(y todo `om up`) genera además:

- en `.vscode/tasks.json`, la task tal cual (`[stack] nombre`) y una versión
  con debug (`[stack] nombre (debug)`) que agrega `debug_args` y corre de fondo;
- en `.vscode/launch.json`, una config que arranca esa versión con debug, espera
  la línea `ready` y se attachea a `debug_port`. Stop solo desconecta el
  debugger: el proceso sigue hasta que lo cierres (si el próximo F5 tiene que
  reemplazarlo, que lo resuelva el propio `run`).

```yaml
tasks:
  runtime-mac:
    description: Runtime nativo en la Mac
    run: sh arch/runtime-mac.sh
    vscode:
      type: java            # java (default) o node
      debug_port: 8707      # el que abre el proceso con debug_args
      debug_args: --debug
      label: Runtime nativo  # opcional, nombre en Run and Debug
      # ready: "regex"      # opcional; default: la línea del agente jdwp / inspector
      # project: mi-proyecto # opcional (java): ver abajo
```

**`project` (java, en tasks y en `services.<svc>.vscode`)** sale como
`projectName` en el launch: el proyecto donde el debugger busca clases y
fuentes. Hace falta cuando el workspace tiene otro proyecto con las mismas
clases en otra versión (por ejemplo, el código fuente actual y los jars que
realmente corren): sin `project`, VS Code puede mostrar la fuente equivocada y
los breakpoints caen en otra línea.

El `debug_port` entra en la validación de puertos repetidos. Las tasks y
configs que agregues a mano en `.vscode/` se conservan; las que llevan el
prefijo `[stack]` son de om, y si ya no salen del `stack.yaml` se borran.

## Montar archivos como volúmenes

Para init scripts u otros archivos que el container espera leer del filesystem (ej `/docker-entrypoint-initdb.d/`), usar `${STACK_DIR}` que apunta al dir del `stack.yaml`:

```yaml
services:
  db:
    image: postgres:16
    volumes:
      - ${STACK_DIR}/init/init-dbs.sql:/docker-entrypoint-initdb.d/01-init.sql:ro
```

## Imágenes ya armadas: `platform:` y `entrypoint:`

Para correr una imagen que no se puede rebuildear (por ejemplo un artefacto
firmado para una certificación) tal cual viene, cambiando solo cómo arranca:

```yaml
services:
  api-security:
    image: <registro>/api-security@sha256:0513e469...   # fijada por digest
    platform: linux/amd64        # la imagen solo existe para amd64: en Apple Silicon corre emulada
    entrypoint: ["node"]         # reemplaza el ENTRYPOINT (su script lee secretos de AWS)
    command: ["dist/src/main.js"]  # pasan a ser los argumentos del entrypoint
    port: 7240
```

Los dos van tal cual al `docker-compose.yaml` y aceptan `by_mode`.

## Stacks que necesitan otro stack: `requires:`

Cuando un stack usa servicios de otro (p.ej. una infra compartida con Postgres, Redis y un emulador de AWS), se declara en `requires:`. El stack requerido se busca como carpeta hermana (`../<stack>`), o en `path:`.

```yaml
requires:
  by_mode:
    local:
      - stack: infra-napa-om
        network: infra                 # su red entra a external_networks con este alias
        services: [postgres, redis-metro, localstack]   # default: todos
        ready:                         # algo más que "estar arriba"
          description: los recursos de AWS de metro sembrados en Moto
          check: bash arch/seed/check.sh metro   # corre en el stack requerido; 0 = listo
          fix: seed metro                        # task del stack requerido que lo arregla

services:
  api-auth:
    extra_networks: [infra]
```

- `om up` (y `om recreate`) verifican antes de levantar que esos services estén corriendo y healthy, y que pase el `check`. Si falta algo, dicen qué y con qué comando arreglarlo, y no levantan nada.
- `om up --with-requires` lo arregla solo: hace `om up` del stack requerido, espera a que esté healthy y corre su `fix`.
- `om down` / `om stop` en un stack que otros están usando avisa quiénes; en una terminal pregunta, en un script pide `--force`.
- `om info` lo muestra en "Necesita".

## Comandos

| comando | descripción |
|---|---|
| `init` | crea `stack.yaml` template en la carpeta actual |
| `sync` | clone/pull de los repos declarados en `services.*.repo` |
| `gen [path] [--out dir]` | rinde `docker-compose.yaml` + `nginx.conf` + scripts en `.stack/` |
| `validate [path]` | solo valida el schema del stack |
| `info` | resumen del stack: documentos, tareas, services, repos, env a completar |
| `vscode` | genera `.vscode/launch.json` (attach + browser) |
| `menu` | menú interactivo de consola |
| `doctor` | verifica docker, puertos y repos |
| `graph [path]` | diagrama Mermaid de la arquitectura |
| `branches [svc] [branch]` | muestra las ramas activas o cambia de rama |
| `up [args]` | `docker compose up -d` (regenera artefactos antes) |
| `down [args]` | `docker compose down` (remueve containers) |
| `stop [args]` | `docker compose stop` (preserva containers) |
| `restart [svc]` | `docker compose restart` (soft, no recrea) |
| `recreate [svc]` | `up -d --force-recreate` (aplica cambios de env) |
| `build [svc]` | `docker compose build` |
| `logs [svc]` | `docker compose logs -f --tail=200` |
| `ps` | `docker compose ps` |
| `shell [svc]` | entra por `sh` a un container |
| `exec <svc> <cmd>` | ejecuta un comando en un container |
| `prune [--force]` | detiene y remueve containers, redes y volúmenes |

Además, cada task declarada en `tasks:` del `stack.yaml` se invoca como
`om <nombre> [args]`, y aparece listada en `om help` y en `om info`.

### `om info` y los documentos del stack

Si al lado del `stack.yaml` hay un `DEUDA.md` o un `DECISIONES.md`, `om info`
los resume arriba de todo: cuántas entradas tiene cada uno y, si los títulos
arrancan con un símbolo, cuántas de cada tipo.

```
Documentos
  DEUDA.md        19 entradas  2 🔴 · 3 🟠 · 10 🟡 · 1 🚩 · 3 ⏳  om deuda
  DECISIONES.md    2 entradas                                    om decisiones
```

No hay vocabulario hardcodeado: se agrupa por el símbolo que encuentre. Si los
archivos no existen, la sección no aparece.

## Forma del stack.yaml

```yaml
name: mi-app
gateway:
  port: 8080
  routes:
    - path: /api
      service: api
    - path: /
      service: web

services:
  api:
    repo: github.com/me/api
    build: ./Dockerfile
    port: 3000
    env:
      DATABASE_URL: postgres://db:5432/app
    needs: [db]

  web:
    repo: github.com/me/web
    build: ./Dockerfile
    port: 3001
    env:
      API_URL: http://api:3000

  db:
    image: postgres:16
    port: 5432
    expose_host: 5433
    env:
      POSTGRES_DB: app
      POSTGRES_PASSWORD: app
```

## Output (en `.stack/`)

- `docker-compose.yaml` — listo para `docker compose up`
- `nginx.conf` — gateway con upstreams resueltos (si declaraste `gateway`)
- `.env` — vars que el compose interpola
- `scripts/<svc>.sh` y `scripts/<svc>.ps1` — correr el módulo nativo (sin docker), con env apuntando al resto del stack. Bash para Mac/Linux, PowerShell para Windows.

Para acciones sobre el stack entero (`up`, `down`, `logs`, `ps`) usá el CLI directamente — funciona igual en los tres OS.
