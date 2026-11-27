import { z } from 'zod';

const serviceNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9_-]*$/, 'service name debe ser kebab/snake-case y empezar con letra');

// Nombre de un mode (p.ej. "local", "cloud"). Mismo formato que stack name.
const modeNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9-]*$/, 'mode debe ser kebab-case y empezar con letra');

const taskNameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z][a-z0-9-]*$/, 'task name debe ser kebab-case y empezar con letra');

// Built-in subcomandos de `om` — un task con cualquiera de estos nombres
// haría que el comando deje de funcionar. La lista la valida el schema
// (no se importa desde cli.ts para evitar el ciclo).
const RESERVED_TASK_NAMES = new Set([
  'init', 'sync', 'gen', 'validate', 'info', 'vscode',
  'up', 'down', 'stop', 'restart', 'build', 'logs', 'ps',
  'help', 'version',
]);

// Una task puede ser un proceso que corre en el HOST (fuera de docker) y que
// conviene depurar desde VS Code. Con `vscode:` om genera en .vscode/ una task
// de VS Code que la corre con `debug_args` y un launch que espera a que el
// proceso imprima `ready` y se attachea a `debug_port`.
const taskVscodeSchema = z.object({
  type: z.enum(['java', 'node']).default('java'),
  debug_port: z.number().int().positive(),
  // Se agregan al final de `run` en la versión con debug (ej. "--debug").
  debug_args: z.string().optional(),
  // Regex de la línea que avisa que el debugger ya escucha. Por defecto, la
  // que imprime el agente de cada runtime.
  ready: z.string().optional(),
  label: z.string().optional(),
  // Java: como en services, el proyecto de las clases y fuentes (`projectName`).
  project: z.string().optional(),
});

const taskSchema = z.object({
  description: z.string().min(1),
  run: z.string().min(1),
  vscode: taskVscodeSchema.optional(),
});

const envValueSchema = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const envMapSchema = z.record(z.string(), envValueSchema);

// Metadata opcional por env var: description + required + from_common.
// El parser pre-normaliza el formato mixed (string vs {value,description,required})
// dejando `env` como Record<string,string> y `env_meta` como esta estructura.
// from_common lo agrega el parser cuando la var fue mergeada desde stack.common_env.
const envMetaEntrySchema = z.object({
  description: z.string().optional(),
  required: z.boolean().optional(),
  from_common: z.boolean().optional(),
});
const envMetaMapSchema = z.record(z.string(), envMetaEntrySchema);

// auth: delega validación de cada request al servicio nombrado vía nginx
// `auth_request`. El servicio auth debe responder 2xx en /authorizer y emitir
// el header `x_decoded_token` con el contexto decodificado — el gateway lo
// renombra a `x-auth-decoded-token` antes de proxyar al upstream (convención
// del stack: authorizer emite `x_decoded_token`, los services lo consumen
// como `x-auth-decoded-token`).
const routeAuthSchema = z.object({
  service: serviceNameSchema,
});

const routeSchema = z.object({
  path: z.string().min(1),
  service: serviceNameSchema,
  strip_prefix: z.boolean().optional(),
  rewrite: z.string().optional(),
  auth: routeAuthSchema.optional(),
});

const gatewaySchema = z.object({
  port: z.number().int().positive(),
  server_name: z.string().optional(),
  routes: z.array(routeSchema).min(1),
});

const vscodeBrowserSchema = z.object({
  url: z.string().optional(),
  label: z.string().optional(),
  // Tamano de la ventana de Chrome, "ANCHOxALTO" (ej. "430x932" para una app de celular).
  window: z.string().regex(/^\d+x\d+$/, 'window va como ANCHOxALTO, ej. 430x932').optional(),
  // true: antes de abrir el navegador, el launch corre `om up <service>` y
  // espera a que la url responda (preLaunchTask). Para pantallas que viven en
  // un container (noVNC, por ejemplo) y que no tiene sentido abrir sin él.
  up: z.boolean().optional(),
  // Argumentos extra de Chrome (`runtimeArgs`), por ejemplo `--host-resolver-rules=...` para abrir
  // un sitio con su nombre de producción apuntando a un container local.
  args: z.array(z.string()).optional(),
});

const vscodeServiceSchema = z.object({
  browser: vscodeBrowserSchema.optional(),
  type: z.string().optional(),
  // Java: proyecto donde el debugger busca clases y fuentes (`projectName`).
  // Hace falta cuando el workspace tiene otro proyecto con las mismas clases
  // en otra versión: sin esto, VS Code puede mostrar la fuente equivocada.
  project: z.string().optional(),
});

const needSchema = z.union([
  serviceNameSchema,
  z.object({
    service: serviceNameSchema,
    condition: z.enum(['service_started', 'service_healthy', 'service_completed_successfully']).optional(),
  }),
]);

const healthcheckSchema = z.object({
  test: z.union([z.string(), z.array(z.string())]),
  interval: z.string().optional(),
  timeout: z.string().optional(),
  retries: z.number().int().positive().optional(),
  start_period: z.string().optional(),
});

// Una entrada de service única. `image` y `build` son mutuamente excluyentes
// pero al menos uno tiene que estar. `repo` es opcional para ambos (sirve a sync).
// Para oneshot, `port` también es opcional (jobs efímeros no escuchan).
const serviceSchema = z
  .object({
    kind: z.enum(['service', 'oneshot']).default('service'),
    // Lista de modes en los que este service participa. Si está ausente, el
    // service va en TODOS los modes (default). El parser filtra los services
    // cuyo `modes:` no incluye el mode activo ANTES de validar con este
    // schema — a esta altura el campo ya fue removido por el pre-proceso.
    // Se declara opcional acá solo para que el doc raw lo acepte; nunca debe
    // sobrevivir a la validación.
    modes: z.array(modeNameSchema).optional(),
    // Redes externas adicionales (además de la `default` propia del stack)
    // a las que este service se conecta. Cada nombre debe estar declarado
    // en `external_networks:` del stack root. Útil para que un service hable
    // con containers de OTRO compose project (e.g. localstack en su propio
    // stack standalone).
    extra_networks: z.array(z.string().min(1)).optional(),
    image: z.string().optional(),
    // Plataforma de la imagen (linux/amd64, linux/arm64). Para imágenes que
    // solo existen para una arquitectura: en una Mac con Apple Silicon una
    // imagen solo amd64 corre emulada y Docker no la elige sola.
    platform: z.string().min(1).optional(),
    build: z.string().optional(),
    repo: z.string().optional(),
    ref: z.string().optional(),
    working_dir: z.string().optional(),
    port: z.number().int().positive().optional(),
    // Puerto de debug del lado del HOST. Por defecto om asume que el proceso
    // no tiene inspector propio: publica host==container e inyecta
    // NODE_OPTIONS=--inspect para abrirlo. Ver debug_port_container.
    debug_port: z.number().int().positive().optional(),
    // Puerto de debug del lado del CONTAINER, cuando difiere del host.
    // Declararlo significa "el proceso abre su propio inspector en este
    // puerto": om entonces solo publica el mapeo y NO inyecta NODE_OPTIONS.
    // Necesario cuando el comando ya trae su --inspect (y peor si un
    // supervisor tipo ts-node-dev --respawn o nest --watch respawnea hijos
    // que heredan el NODE_OPTIONS y pelean el mismo puerto), o para un jdwp
    // de JVM que escucha en el 5005 de costumbre.
    debug_port_container: z.number().int().positive().optional(),
    env: envMapSchema.optional(),
    env_meta: envMetaMapSchema.optional(),
    needs: z.array(needSchema).optional(),
    healthcheck: healthcheckSchema.optional(),
    expose_host: z.number().int().positive().optional(),
    extra_ports: z.array(z.string()).optional(),
    volumes: z.array(z.string()).optional(),
    // Lista de directorios que el renderer "shadow-ea" con named volumes para
    // que no atraviesen el bind mount del repo (i.e. cruzar VirtioFS host↔VM
    // en Mac es lento, y los binarios nativos de node_modules son por-OS).
    // Solo aplica si el service tiene un bind mount ${REPOS_DIR}/X:<working_dir>.
    // - undefined: usa defaults (node_modules, .next, dist, build, .turbo)
    // - []: opt-out total
    // - lista custom: reemplaza los defaults
    // Si el dev declaró manualmente un volume cuyo target coincide con
    // <working_dir>/<dir>, no se duplica.
    shadow_dirs: z.array(z.string().min(1)).optional(),
    // Reemplaza el ENTRYPOINT de la imagen. Para correr una imagen ya armada
    // (p.ej. un artefacto firmado que no se puede rebuildear) sin su script
    // de arranque; `command:` pasa a ser los argumentos de este entrypoint.
    entrypoint: z.union([z.string(), z.array(z.string())]).optional(),
    command: z.union([z.string(), z.array(z.string())]).optional(),
    databases: z.array(z.string().min(1)).optional(),
    vscode: vscodeServiceSchema.optional(),
  })
  .superRefine((svc, ctx) => {
    const hasImage = svc.image !== undefined;
    const hasBuild = svc.build !== undefined;
    if (hasImage === hasBuild) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: hasImage
          ? 'no pueden coexistir image: y build: en el mismo service'
          : 'el service necesita image: o build:',
      });
    }
    if (hasBuild && svc.repo === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['repo'],
        message: 'build: requiere repo: para resolver el build context',
      });
    }
    if (svc.debug_port_container !== undefined && svc.debug_port === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['debug_port_container'],
        message: 'debug_port_container: requiere debug_port: (es el puerto host al que mapea)',
      });
    }
    if (svc.kind === 'service' && svc.port === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['port'],
        message: 'port: es obligatorio para kind: service (omitilo solo en kind: oneshot)',
      });
    }
    if (svc.databases !== undefined && svc.databases.length > 0) {
      const img = svc.image ?? '';
      if (!/^postgres(:|$)/i.test(img)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['databases'],
          message: `databases: solo soportado en image: postgres (recibido: ${img || '(none)'})`,
        });
      }
    }
  });

// Otro stack que tiene que estar arriba antes que este (p.ej. la infra
// compartida con Postgres, Redis y el emulador de AWS). `om up` lo verifica y,
// si falta algo, dice qué y cómo arreglarlo; con --with-requires lo levanta.
const requireSchema = z.object({
  // Nombre del stack requerido: se busca como carpeta hermana de este
  // workspace (../<stack>/arch/stack.yaml o ../<stack>/stack.yaml).
  stack: z.string().min(1),
  // Carpeta del stack requerido, relativa a este workspace, si no es hermana.
  path: z.string().min(1).optional(),
  // Mode del stack requerido, si declara modes y no se quiere su default_mode.
  mode: modeNameSchema.optional(),
  // Alias de red: om agrega la red del stack requerido a external_networks
  // con este alias, para usarla en `extra_networks` de los services.
  network: z.string().min(1).optional(),
  // Services del stack requerido que tienen que estar corriendo (y healthy si
  // declaran healthcheck). Default: todos.
  services: z.array(serviceNameSchema).optional(),
  // Algo que el stack requerido tiene que tener además de estar arriba (p.ej.
  // datos sembrados en un emulador sin persistencia). `check` es un comando de
  // shell que corre en el workspace del stack requerido y sale 0 si está
  // listo; `fix` es la task de ese stack que lo deja listo (con sus args).
  ready: z
    .object({
      description: z.string().min(1),
      check: z.string().min(1),
      fix: z.string().min(1),
    })
    .optional(),
});

export type Require = z.infer<typeof requireSchema>;

export const stackSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(/^[a-z][a-z0-9-]*$/, 'name debe ser kebab-case y empezar con letra'),
    // Modes declarados. Si está presente, el dev DEBE pasar --mode=<x> al
    // generar (o setear default_mode). El parser mete el mode en el `name`
    // final, antes del sufijo `-om` (p.ej. name: stage-om + mode: local →
    // stage-local-om), para que ambos modes puedan coexistir levantados y el
    // proyecto siga terminando en `-om`.
    modes: z.array(modeNameSchema).min(1).optional(),
    default_mode: modeNameSchema.optional(),
    // Redes docker externas a las que algunos services del stack se pueden
    // conectar (además de la `default` propia). Map de <alias-local>: <nombre
    // real de la network docker> — el alias es como el service la referencia
    // en su `extra_networks`. Útil para hablar con containers de otros stacks
    // (p.ej. localstack viviendo en su propio compose project).
    external_networks: z.record(z.string(), z.string()).optional(),
    // Stacks que tienen que estar arriba antes que este. Ver requireSchema.
    requires: z.array(requireSchema).optional(),
    gateway: gatewaySchema.optional(),
    // Variables de plantilla para el stack. Se escriben al .env (al lado de
    // REPOS_DIR, STACK_DIR) y docker compose las interpola en cualquier ${VAR}
    // del docker-compose.yaml. Útil para no repetir un valor (dominio público,
    // versión de imagen, etc) en N lugares del yaml.
    vars: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]).transform(String)).optional(),
    // Vars compartidas: se auto-inyectan a TODOS los services. Si un service
    // declara la misma var en su env:, gana el del service.
    common_env: envMapSchema.optional(),
    common_env_meta: envMetaMapSchema.optional(),
    services: z
      .record(serviceNameSchema, serviceSchema)
      .refine((s) => Object.keys(s).length > 0, { message: 'el stack debe tener al menos un service' }),
    // Tareas operativas del stack — scripts/comandos que el dev quiere
    // invocar a demanda (no son parte del runtime declarativo). Cada task
    // se ejecuta como `om <task-name> [args...]` con cwd = workspaceRoot
    // (el dir del stack.yaml), heredando el entorno y stdio del padre.
    tasks: z.record(taskNameSchema, taskSchema).optional(),
  })
  .superRefine((stack, ctx) => {
    const names = new Set(Object.keys(stack.services));

    if (stack.gateway) {
      for (const [i, route] of stack.gateway.routes.entries()) {
        if (!names.has(route.service)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['gateway', 'routes', i, 'service'],
            message: `route apunta a service inexistente: ${route.service}`,
          });
        }
        if (route.auth && !names.has(route.auth.service)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['gateway', 'routes', i, 'auth', 'service'],
            message: `auth.service apunta a service inexistente: ${route.auth.service}`,
          });
        }
      }
    }

    for (const [svcName, svc] of Object.entries(stack.services)) {
      for (const [i, dep] of (svc.needs ?? []).entries()) {
        const depName = typeof dep === 'string' ? dep : dep.service;
        if (!names.has(depName)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['services', svcName, 'needs', i],
            message: `needs apunta a service inexistente: ${depName}`,
          });
        }
        if (depName === svcName) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['services', svcName, 'needs', i],
            message: `un service no puede depender de sí mismo`,
          });
        }
      }
    }

    const hostPorts = new Map<number, string[]>();
    if (stack.gateway) hostPorts.set(stack.gateway.port, ['gateway']);
    for (const [svcName, svc] of Object.entries(stack.services)) {
      if (svc.expose_host !== undefined) {
        const list = hostPorts.get(svc.expose_host) ?? [];
        list.push(svcName);
        hostPorts.set(svc.expose_host, list);
      }
      if (svc.debug_port !== undefined) {
        const list = hostPorts.get(svc.debug_port) ?? [];
        list.push(`${svcName}.debug_port`);
        hostPorts.set(svc.debug_port, list);
      }
    }
    for (const [taskName, task] of Object.entries(stack.tasks ?? {})) {
      if (task.vscode) {
        const list = hostPorts.get(task.vscode.debug_port) ?? [];
        list.push(`tasks.${taskName}.vscode.debug_port`);
        hostPorts.set(task.vscode.debug_port, list);
      }
    }
    for (const [port, owners] of hostPorts) {
      if (owners.length > 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['services'],
          message: `puerto host ${port} reclamado por: ${owners.join(', ')}`,
        });
      }
    }

    for (const taskName of Object.keys(stack.tasks ?? {})) {
      if (RESERVED_TASK_NAMES.has(taskName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['tasks', taskName],
          message: `task '${taskName}' colisiona con un subcomando built-in de om`,
        });
      }
    }

    // default_mode: si está, debe estar en la lista de modes declarados.
    if (stack.default_mode !== undefined) {
      if (!stack.modes || !stack.modes.includes(stack.default_mode)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['default_mode'],
          message: `default_mode '${stack.default_mode}' no está en modes: [${(stack.modes ?? []).join(', ')}]`,
        });
      }
    }

    // Un stack requerido una sola vez.
    const requiredStacks = new Set<string>();
    for (const [i, req] of (stack.requires ?? []).entries()) {
      if (requiredStacks.has(req.stack)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['requires', i, 'stack'],
          message: `el stack '${req.stack}' aparece dos veces en requires`,
        });
      }
      requiredStacks.add(req.stack);
    }

    // extra_networks de cada service deben estar declaradas en external_networks
    // (las de requires.network ya las agregó el parser).
    const externals = new Set(Object.keys(stack.external_networks ?? {}));
    for (const [svcName, svc] of Object.entries(stack.services)) {
      for (const [i, net] of (svc.extra_networks ?? []).entries()) {
        if (!externals.has(net)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['services', svcName, 'extra_networks', i],
            message: `extra_networks referencia '${net}' que no está en external_networks: [${[...externals].join(', ')}]`,
          });
        }
      }
    }
  });

export type Stack = z.infer<typeof stackSchema>;
export type Service = Stack['services'][string];

export function hasBuild(svc: Service): boolean {
  return svc.build !== undefined;
}

export function hasRepo(svc: Service): svc is Service & { repo: string } {
  return typeof svc.repo === 'string' && svc.repo.length > 0;
}

// Imágenes que corren un JVM — su debugger es jdwp, no el inspector de Node.
// Usado por el renderer de compose (para no inyectarles NODE_OPTIONS) y por el
// de vscode (para emitir type: java). Los dos tienen que coincidir.
export function isJvmImage(image: string | undefined): boolean {
  if (!image) return false;
  return /maven|gradle|openjdk|eclipse-temurin|\bjava\b/i.test(image);
}

// Puerto de debug del lado del container (el host es siempre `debug_port`).
export function containerDebugPort(svc: Service): number | undefined {
  if (svc.debug_port === undefined) return undefined;
  return svc.debug_port_container ?? svc.debug_port;
}

// ¿El proceso abre su propio inspector/agente de debug? Si es así, om solo
// publica el puerto y no inyecta nada al environment. Es el caso cuando el
// dev declaró un `debug_port_container` explícito (el comando ya trae su
// --inspect) o cuando la imagen es un JVM (el agente jdwp va en el command).
export function ownsDebugAgent(svc: Service): boolean {
  return svc.debug_port_container !== undefined || isJvmImage(svc.image);
}
