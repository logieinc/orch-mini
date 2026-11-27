import { stringify as stringifyYaml } from 'yaml';
import { repoSlug } from '../repo.js';
import { containerDebugPort, hasBuild, ownsDebugAgent, type Stack, type Service } from '../schema.js';
import { renderDbInit } from './db-init.js';

const REPOS_DIR_VAR = '${REPOS_DIR}';
const STACK_DIR_VAR = '${STACK_DIR}';

// Directorios "regenerables" que deben vivir dentro del VM Linux (no cruzar
// el bind mount al host macOS). node_modules tiene además el problema de los
// binarios nativos OS-specific. Lista usada si el service no declara
// shadow_dirs explícitamente.
const DEFAULT_SHADOW_DIRS = ['node_modules', '.next', 'dist', 'build', '.turbo'];

export function renderCompose(stack: Stack): string {
  const services: Record<string, unknown> = {};
  const namedVolumes = new Set<string>();

  // Pre-calcular qué services son oneshot — necesario para decidir el formato
  // de depends_on cuando otros services los referencian.
  const oneshotSet = new Set(
    Object.entries(stack.services)
      .filter(([, svc]) => svc.kind === 'oneshot')
      .map(([name]) => name),
  );

  // db-init: auto-mount de scripts SQL para services postgres con databases:.
  const dbInitFiles = renderDbInit(stack);
  const dbInitByService = new Map(dbInitFiles.map((f) => [f.service, f]));

  for (const [name, svc] of Object.entries(stack.services)) {
    const entry: Record<string, unknown> = {
      container_name: `${stack.name}-${name}`,
    };

    if (hasBuild(svc)) {
      const buildStr = svc.build!;
      if (buildStr.startsWith('./') || buildStr.startsWith('../')) {
        const cleanPath = buildStr.replace(/\\/g, '/');
        if (cleanPath.endsWith('/Dockerfile') || cleanPath.endsWith('Dockerfile')) {
          const lastSlash = cleanPath.lastIndexOf('/');
          const dir = cleanPath.slice(0, lastSlash);
          entry.build = {
            context: `${STACK_DIR_VAR}/../${dir}`,
            dockerfile: 'Dockerfile',
          };
        } else {
          entry.build = {
            context: `${STACK_DIR_VAR}/../${cleanPath}`,
            dockerfile: 'Dockerfile',
          };
        }
      } else {
        entry.build = {
          context: `${REPOS_DIR_VAR}/${repoSlug(svc.repo!)}`,
          dockerfile: buildStr,
        };
      }
    } else {
      entry.image = svc.image;
    }

    if (svc.platform !== undefined) {
      entry.platform = svc.platform;
    }

    if (svc.working_dir !== undefined) {
      entry.working_dir = svc.working_dir;
    }

    if (svc.port !== undefined) {
      entry.expose = [String(svc.port)];
    }

    const ports: string[] = [];
    if (svc.expose_host !== undefined && svc.port !== undefined) {
      ports.push(`${svc.expose_host}:${svc.port}`);
    }
    // host:container — iguales salvo que el service declare debug_port_container.
    if (svc.debug_port !== undefined) {
      ports.push(`${svc.debug_port}:${containerDebugPort(svc)}`);
    }
    if (svc.extra_ports !== undefined) {
      ports.push(...svc.extra_ports);
    }
    if (ports.length > 0) entry.ports = ports;

    const environment: Record<string, string> = { ...(svc.env ?? {}) };
    // Inyectar el inspector de Node SOLO si el proceso no abre el suyo. Un
    // service que declara debug_port_container, o que corre sobre un JVM, ya
    // se ocupa (--inspect propio en el command, o el agente jdwp): meterle un
    // NODE_OPTIONS ahí es, en el mejor caso, una env var muerta y, en el peor,
    // dos procesos peleando el mismo puerto cuando el runner respawnea hijos.
    if (svc.debug_port !== undefined && !ownsDebugAgent(svc)) {
      const inspectFlag = `--inspect=0.0.0.0:${containerDebugPort(svc)}`;
      environment.NODE_OPTIONS = environment.NODE_OPTIONS
        ? `${environment.NODE_OPTIONS} ${inspectFlag}`
        : inspectFlag;
    }
    if (Object.keys(environment).length > 0) {
      entry.environment = environment;
    }

    // Volumes — combinar declarados + auto-mount del db-init + auto-shadow
    // de dirs regenerables (node_modules, .next, etc) si hay bind del repo.
    const volumes: string[] = [...(svc.volumes ?? [])];
    const dbInit = dbInitByService.get(name);
    if (dbInit) {
      volumes.push(`./${dbInit.path}:${dbInit.mountTarget}:ro`);
    }
    for (const shadow of autoShadowVolumes(name, svc, volumes)) {
      volumes.push(shadow);
    }
    if (volumes.length > 0) {
      entry.volumes = volumes;
      for (const v of volumes) {
        const namedVol = extractNamedVolume(v);
        if (namedVol) namedVolumes.add(namedVol);
      }
    }

    if (svc.entrypoint !== undefined) {
      entry.entrypoint = svc.entrypoint;
    }

    if (svc.command !== undefined) {
      entry.command = svc.command;
    }

    if (svc.healthcheck !== undefined) {
      entry.healthcheck = svc.healthcheck;
    }

    if (svc.needs && svc.needs.length > 0) {
      entry.depends_on = renderDependsOn(svc.needs, oneshotSet, stack.services);
    }

    // networks: 'default' siempre + cualquier external declarada en extra_networks.
    entry.networks = ['default', ...(svc.extra_networks ?? [])];
    // oneshot: corre una vez y termina sin restartear.
    entry.restart = svc.kind === 'oneshot' ? 'no' : 'unless-stopped';

    services[name] = entry;
  }

  if (stack.gateway) {
    services.gateway = renderGatewayService(stack, oneshotSet);
  }

  // networks: 'default' (managed por este compose) + cada external declarada
  // a nivel stack, marcada como `external: true` para que docker-compose la
  // busque por nombre existente en lugar de crearla.
  const networks: Record<string, unknown> = {
    default: { name: `${stack.name}_default` },
  };
  for (const [alias, dockerName] of Object.entries(stack.external_networks ?? {})) {
    networks[alias] = { name: dockerName, external: true };
  }

  const compose: Record<string, unknown> = {
    name: stack.name,
    services,
    networks,
  };

  if (namedVolumes.size > 0) {
    compose.volumes = Object.fromEntries(
      [...namedVolumes].sort().map((n) => [n, { name: `${stack.name}_${n}` }]),
    );
  }

  return stringifyYaml(compose, { lineWidth: 0 });
}

function renderDependsOn(needs: any[], oneshotSet: Set<string>, services: Stack['services']): unknown {
  const hasOneshot = needs.some((n) => {
    const name = typeof n === 'string' ? n : n.service;
    return oneshotSet.has(name);
  });

  const hasCustomCondition = needs.some((n) => {
    const name = typeof n === 'string' ? n : n.service;
    if (typeof n === 'object' && n.condition !== undefined) return true;
    if (services[name]?.healthcheck !== undefined) return true;
    return false;
  });

  if (!hasOneshot && !hasCustomCondition) {
    return needs.map((n) => (typeof n === 'string' ? n : n.service));
  }

  const out: Record<string, { condition: string }> = {};
  for (const n of needs) {
    const name = typeof n === 'string' ? n : n.service;
    let cond = 'service_started';
    if (typeof n === 'object' && n.condition) {
      cond = n.condition;
    } else if (oneshotSet.has(name)) {
      cond = 'service_completed_successfully';
    } else if (services[name]?.healthcheck !== undefined) {
      cond = 'service_healthy';
    }
    out[name] = { condition: cond };
  }
  return out;
}

function renderGatewayService(
  stack: Stack,
  oneshotSet: Set<string>,
): Record<string, unknown> {
  const targets = [...new Set(stack.gateway!.routes.map((r) => r.service))];
  return {
    container_name: `${stack.name}-gateway`,
    image: 'nginx:1.27-alpine',
    ports: [`${stack.gateway!.port}:80`],
    volumes: ['./nginx.conf:/etc/nginx/nginx.conf:ro'],
    depends_on: renderDependsOn(targets, oneshotSet, stack.services),
    networks: ['default'],
    restart: 'unless-stopped',
  };
}

function extractNamedVolume(spec: string): string | null {
  const colonIdx = spec.indexOf(':');
  if (colonIdx <= 0) return null;
  const left = spec.slice(0, colonIdx);
  if (left.startsWith('/') || left.startsWith('.') || left.includes('$')) return null;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(left)) return null;
  return left;
}

// Devuelve el target (path container) de una spec `<src>:<target>[:<mode>]`.
function volumeTarget(spec: string): string | null {
  const parts = spec.split(':');
  if (parts.length < 2) return null;
  return parts[1] ?? null;
}

// Auto-shadow: si el service monta su repo en working_dir vía bind
// (${REPOS_DIR}/...:<working_dir>), generar named volumes que "tapen" los
// dirs regenerables (node_modules, .next, ...) sobre ese mount. Evita que
// esos dirs cruzen el filesystem boundary host↔VM en Mac (lento) y
// resuelve los binarios nativos OS-specific de node_modules.
function autoShadowVolumes(
  serviceName: string,
  svc: Service,
  existingVolumes: string[],
): string[] {
  if (!svc.working_dir) return [];

  // El bind del repo tiene que existir y mapear a working_dir.
  const repoBind = existingVolumes.find((v) => {
    const target = volumeTarget(v);
    if (target !== svc.working_dir) return false;
    return v.startsWith(`${REPOS_DIR_VAR}/`);
  });
  if (!repoBind) return [];

  const dirs = svc.shadow_dirs ?? DEFAULT_SHADOW_DIRS;
  if (dirs.length === 0) return [];

  const existingTargets = new Set(
    existingVolumes.map((v) => volumeTarget(v)).filter((t): t is string => t !== null),
  );

  const out: string[] = [];
  for (const dir of dirs) {
    const target = `${svc.working_dir}/${dir}`;
    if (existingTargets.has(target)) continue;
    const volName = shadowVolumeName(serviceName, dir);
    out.push(`${volName}:${target}`);
  }
  return out;
}

// Convención de nombre: <service-en-snake>_<dir-sanitizado>. El dir pierde
// el punto inicial (.next → next) y resto de chars no-alphanum se vuelven _.
// Replica el patrón histórico `api_auth_node_modules`, `fe_backoffice_v2_next`.
function shadowVolumeName(serviceName: string, dir: string): string {
  const svc = serviceName.replace(/-/g, '_');
  const d = dir.replace(/^\./, '').replace(/[^a-zA-Z0-9_]/g, '_');
  return `${svc}_${d}`;
}
