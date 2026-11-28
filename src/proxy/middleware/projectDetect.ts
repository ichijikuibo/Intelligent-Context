import type { Request, Response, NextFunction } from 'express';
import * as path from 'path';
import { projectMembersRepo } from '../../db/repositories/projectMembers';
import { projectsRepo } from '../../db/repositories/projects';
import { logger } from '../../utils/logger';
import type { ChatMessage } from '../adapters/adapter';
import { contentToText } from '../../utils/messageContent';
import { recordClientInfo } from '../clientInfo';

declare global {
  // Augment Express request with detected project
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      projectId?: string;
      projectName?: string;
      projectRoot?: string;
      /** How the project was detected (header / body-hint / pattern / first / default) */
      projectSource?: string;
    }
  }
}

/**
 * Extract file paths from message content strings.
 * Matches absolute paths (C:\..., /home/...) and relative paths (./..., ../...).
 */
function extractFilePaths(messages: ChatMessage[]): string[] {
  const results: string[] = [];
  const pathRe = /(?:[a-zA-Z]:[\\/]|\/|\.\.?[\\/])\S+/g;

  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    const text = contentToText(msg.content);
    for (const match of text.matchAll(pathRe)) {
      const trimmed = match[0].replace(/[,;)}\]]+$/, '');
      results.push(trimmed);
    }
  }

  return results;
}

type ProjectRecord = NonNullable<Awaited<ReturnType<typeof projectsRepo.findById>>>;

/** Lower-case, forward-slash form of a path for loose comparison across machines and OSes. */
export function normalizeWorkspacePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** Last path segment of a workspace path (`C:\src\app` → `app`). */
export function workspaceFolderName(value: string): string {
  const normalised = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return normalised.slice(normalised.lastIndexOf('/') + 1);
}

/**
 * Variants of a path a pattern is tested against: as given, with forward
 * slashes, and with a trailing separator (so `app[\\/]` matches the bare root).
 */
function pathVariants(paths: string[]): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    const value = raw.trim();
    if (!value) continue;
    const forward = value.replace(/\\/g, '/');
    for (const candidate of [value, forward]) {
      out.add(candidate);
      out.add(/[\\/]$/.test(candidate) ? candidate : `${candidate}${candidate.includes('\\') ? '\\' : '/'}`);
    }
  }
  return [...out];
}

/**
 * Test a project's `pathPattern` against paths. Patterns are case-insensitive
 * regular expressions; an invalid regex is treated as a literal substring.
 */
export function pathPatternMatches(pattern: string | null | undefined, paths: string[]): boolean {
  if (!pattern || !pattern.trim()) return false;
  const variants = pathVariants(paths);
  try {
    const re = new RegExp(pattern, 'i');
    return variants.some((p) => re.test(p));
  } catch {
    const needle = pattern.toLowerCase();
    return variants.some((p) => p.toLowerCase().includes(needle));
  }
}

export type WorkspaceMatchReason = 'path-pattern' | 'root-path' | 'name';

export interface WorkspaceProjectMatch {
  project: ProjectRecord;
  reasons: WorkspaceMatchReason[];
  score: number;
}

/**
 * Rank projects by how well they match a workspace. Built for shared,
 * multi-user deployments where each person's checkout lives at a different
 * path, so the configured `pathPattern` regex is the strongest signal:
 *
 *   path-pattern (100 + pattern length, longer = more specific)
 *   root-path    (50, same path after normalising slashes and case)
 *   name         (10, folder name equals the project name)
 *
 * Projects with no matching signal are left out.
 */
export function rankProjectsForWorkspace(
  projects: ProjectRecord[],
  workspacePath: string,
  workspaceName?: string,
): WorkspaceProjectMatch[] {
  const root = workspacePath.trim();
  const normalisedRoot = root ? normalizeWorkspacePath(root) : '';
  const folder = (workspaceName?.trim() || (root ? workspaceFolderName(root) : '')).toLowerCase();

  const matches: WorkspaceProjectMatch[] = [];
  for (const project of projects) {
    const reasons: WorkspaceMatchReason[] = [];
    let score = 0;
    if (root && pathPatternMatches(project.pathPattern, [root])) {
      reasons.push('path-pattern');
      score += 100 + (project.pathPattern?.length ?? 0);
    }
    if (normalisedRoot && project.rootPath && normalizeWorkspacePath(project.rootPath) === normalisedRoot) {
      reasons.push('root-path');
      score += 50;
    }
    if (folder && project.name.trim().toLowerCase() === folder) {
      reasons.push('name');
      score += 10;
    }
    if (reasons.length > 0) matches.push({ project, reasons, score });
  }
  return matches.sort((a, b) => b.score - a.score);
}

async function matchByPathPatternForUser(
  paths: string[],
  req: Request
): Promise<ProjectRecord | undefined> {
  const candidates = req.user
    ? await projectsRepo.findAllWithPathPatternsForUser(req.user)
    : await projectsRepo.findAllWithPathPatterns();
  if (candidates.length === 0) return undefined;

  // Sort by pattern specificity: longer patterns first (more specific match)
  const ranked = [...candidates].sort(
    (a, b) => (b.pathPattern?.length ?? 0) - (a.pathPattern?.length ?? 0)
  );

  for (const project of ranked) {
    if (pathPatternMatches(project.pathPattern, paths)) {
      logger.info('Project detected via path pattern', {
        pattern: project.pathPattern,
        project: project.name,
      });
      return project;
    }
  }
  return undefined;
}

async function assignProject(req: Request, project: Awaited<ReturnType<typeof projectsRepo.findById>>, source: string): Promise<void> {
  if (!project) return;
  req.projectId = project.id;
  req.projectName = project.name;
  req.projectRoot = project.rootPath;
  req.projectSource = source;
  recordClientInfo(req, project.name);
}

/**
 * Match a client-supplied workspace name against existing projects.
 * This is a softer signal than the root path — it only matches projects that
 * already exist and never auto-creates one.
 */
async function matchByProjectName(
  name: string,
  req: Request
): Promise<Awaited<ReturnType<typeof projectsRepo.findById>> | undefined> {
  const matched = await projectsRepo.findByName(name);
  if (!matched) return undefined;

  if (!(await canAccessProject(req, matched.id))) {
    logger.info('Project name hint matched a project the user cannot access', { name });
    return undefined;
  }

  logger.info('Project detected via name hint', { name, project: matched.name });
  return matched;
}

async function canAccessProject(req: Request, projectId: string): Promise<boolean> {
  if (!req.user) return true;
  return projectMembersRepo.canAccessProject(req.user, projectId);
}

type DetectedProject = ProjectRecord;

/** Outcome of running the project detection chain against a request. */
export type ProjectResolution =
  | { kind: 'project'; project: DetectedProject; source: string }
  | { kind: 'forbidden' }
  | { kind: 'none'; source: string };

export interface ResolveProjectOptions {
  /**
   * Create a project from an unmatched workspace root (admin/power users only).
   * The proxy keeps this for single-user setups. Shared surfaces (MCP, agent
   * hooks) turn it off: each employee's checkout lives at a different path, so
   * auto-creating would split one codebase's knowledge into per-person
   * projects. They fall back to the default project and let the agent choose
   * from `list_projects` instead.
   */
  autoCreate?: boolean;
}

/**
 * Match an explicit workspace root against existing projects, most specific
 * signal first: exact stored root → `pathPattern` regex → folder name.
 */
async function matchWorkspaceRoot(
  rawRoot: string,
  req: Request,
  source: string,
): Promise<ProjectResolution | undefined> {
  const normalised = path.normalize(rawRoot);
  const existing = await projectsRepo.findByRootPath(normalised);
  if (existing) {
    if (!(await canAccessProject(req, existing.id))) return { kind: 'forbidden' };
    return { kind: 'project', project: existing, source };
  }

  // Same ranking list_projects shows the agent, so hooks, MCP and the agent agree.
  const accessible = req.user ? await projectsRepo.findAllForUser(req.user) : await projectsRepo.findAll();
  const best = rankProjectsForWorkspace(accessible, rawRoot)[0];
  if (best) {
    logger.info('Project detected from workspace root', {
      project: best.project.name,
      reasons: best.reasons,
    });
    return { kind: 'project', project: best.project, source: `${source}-${best.reasons[0]}` };
  }
  return undefined;
}

/** Create a project for an unmatched root, when the caller may. */
async function createFromRoot(rawRoot: string, req: Request, source: string): Promise<ProjectResolution> {
  if (!req.user || req.user.role === 'admin' || req.user.role === 'power_user') {
    const project = await projectsRepo.upsertByRootPath(path.normalize(rawRoot));
    if (req.user && !req.user.accessAllProjects && req.user.role !== 'admin') {
      await projectMembersRepo.grant(project.id, req.user.id);
    }
    return { kind: 'project', project, source };
  }
  return { kind: 'none', source: `unmatched-${source}` };
}

/**
 * Run the project detection chain against a request without touching the
 * response. Shared by the proxy middleware, the MCP endpoint and the Claude
 * Code plugin hook endpoints so every surface attributes work identically.
 *
 * Chain: workspace root (header, then body hint) matched by exact root →
 * `pathPattern` → folder name → `X-IC-Project-Name` hint → `pathPattern` over
 * file paths in user messages → auto-create (proxy only) → default project.
 */
export async function resolveRequestProject(
  req: Request,
  options: ResolveProjectOptions = {},
): Promise<ProjectResolution> {
  const autoCreate = options.autoCreate ?? true;
  const body = req.body as Record<string, unknown> | undefined;

  // Option A: Explicit header (IDE extension, Claude Code plugin, curl), else
  // Option B: a body hint (some tools send the workspace path).
  const rootHeader =
    (req.headers['x-project-root'] as string | undefined) ||
    (req.headers['x-workspace-root'] as string | undefined);
  const bodyRoot =
    (typeof body?.workspace_root === 'string' ? body.workspace_root : undefined) ||
    (typeof body?.project_root === 'string' ? body.project_root : undefined);
  const root = rootHeader?.trim()
    ? { value: rootHeader.trim(), source: 'header' }
    : bodyRoot?.trim()
      ? { value: bodyRoot.trim(), source: 'body-hint' }
      : undefined;

  if (root) {
    const matched = await matchWorkspaceRoot(root.value, req, root.source);
    if (matched) return matched;
  }

  // Option B2: Workspace name hint (softer than root path). IDE extensions such
  // as the Intelligent Context VS Code extension send the workspace name via
  // `X-IC-Project-Name` because the path can differ between machines/containers.
  const projectNameHint = req.headers['x-ic-project-name'] as string | undefined;
  if (projectNameHint && projectNameHint.trim()) {
    const matched = await matchByProjectName(projectNameHint.trim(), req);
    if (matched) return { kind: 'project', project: matched, source: 'name-hint' };
    logger.info('Project name hint did not match an existing project', {
      projectNameHint,
    });
  }

  // Option B3: Heuristic — match file paths in messages against project pathPattern
  const messages = Array.isArray(body?.messages) ? (body?.messages as ChatMessage[]) : [];
  const filePaths = extractFilePaths(messages);
  if (filePaths.length > 0) {
    const matched = await matchByPathPatternForUser(filePaths, req);
    if (matched) return { kind: 'project', project: matched, source: 'pattern' };
  }

  // Option B4: Register the unmatched root as a new project (proxy only).
  if (root && autoCreate) {
    return createFromRoot(root.value, req, root.source);
  }

  // Option C: Fall back to the seeded default project only when this user can access it.
  const defaultProject = await projectsRepo.ensureDefaultProject();
  if (await canAccessProject(req, defaultProject.id)) {
    logger.info('No project detected; using default project');
    return { kind: 'project', project: defaultProject, source: 'default' };
  }

  logger.info('No project detected and default project is not accessible; proxying without context');
  return { kind: 'none', source: 'none' };
}

export async function projectDetectMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const resolution = await resolveRequestProject(req);

  if (resolution.kind === 'forbidden') {
    res.status(403).json({ error: { message: 'You do not have access to this project.', type: 'auth_error' } });
    return;
  }

  if (resolution.kind === 'project') {
    await assignProject(req, resolution.project, resolution.source);
  } else {
    req.projectSource = resolution.source;
    recordClientInfo(req, null);
  }
  next();
}
