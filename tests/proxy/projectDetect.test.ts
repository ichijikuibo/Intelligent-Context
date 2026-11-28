import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  projectsRepo: {
    upsertByRootPath: vi.fn(),
    findByRootPath: vi.fn(),
    findByName: vi.fn(),
    findAllWithPathPatterns: vi.fn(),
    findAllWithPathPatternsForUser: vi.fn(),
    findAll: vi.fn(),
    findAllForUser: vi.fn(),
    ensureDefaultProject: vi.fn(),
  },
  projectMembersRepo: {
    canAccessProject: vi.fn(),
    grant: vi.fn(),
  },
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../src/db/repositories/projects', () => ({
  projectsRepo: mocks.projectsRepo,
}));

vi.mock('../../src/db/repositories/projectMembers', () => ({
  projectMembersRepo: mocks.projectMembersRepo,
}));

vi.mock('../../src/utils/logger', () => ({
  logger: mocks.logger,
}));

import {
  projectDetectMiddleware,
  resolveRequestProject,
  rankProjectsForWorkspace,
  pathPatternMatches,
} from '../../src/proxy/middleware/projectDetect';
import { getLastClientInfo, resetClientInfo } from '../../src/proxy/clientInfo';

function makeReq(body: Record<string, unknown> = {}, headers: Record<string, unknown> = {}) {
  return {
    body,
    headers,
  } as Parameters<typeof projectDetectMiddleware>[0];
}

function makeRes() {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as unknown as Parameters<typeof projectDetectMiddleware>[1];
}

describe('projectDetectMiddleware', () => {
  beforeEach(() => {
    mocks.projectsRepo.upsertByRootPath.mockReset();
    mocks.projectsRepo.findByRootPath.mockReset();
    mocks.projectsRepo.findByName.mockReset();
    mocks.projectsRepo.findAllWithPathPatterns.mockReset();
    mocks.projectsRepo.findAllWithPathPatternsForUser.mockReset();
    mocks.projectsRepo.ensureDefaultProject.mockReset();
    mocks.projectMembersRepo.canAccessProject.mockReset();
    mocks.projectMembersRepo.grant.mockReset();
    mocks.logger.info.mockReset();
    resetClientInfo();

    mocks.projectsRepo.findByName.mockResolvedValue(undefined);
    mocks.projectsRepo.findAllWithPathPatterns.mockResolvedValue([]);
    mocks.projectsRepo.findAllWithPathPatternsForUser.mockResolvedValue([]);
    mocks.projectsRepo.findAll.mockReset().mockResolvedValue([]);
    mocks.projectsRepo.findAllForUser.mockReset().mockResolvedValue([]);
    mocks.projectMembersRepo.canAccessProject.mockResolvedValue(true);
  });

  it('uses the seeded default project when no match is found', async () => {
    mocks.projectsRepo.ensureDefaultProject.mockResolvedValue({
      id: 'default-project',
      name: 'Default Project',
      rootPath: 'default',
      pathPattern: null,
      isDefault: true,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = makeReq({ messages: [] });
    const next = vi.fn();

    await projectDetectMiddleware(req, makeRes(), next);

    expect(mocks.projectsRepo.ensureDefaultProject).toHaveBeenCalledTimes(1);
    expect(req.projectId).toBe('default-project');
    expect(req.projectName).toBe('Default Project');
    expect(req.projectRoot).toBe('default');
    expect(req.projectSource).toBe('default');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('prefers the workspace hint before falling back to the default project', async () => {
    mocks.projectsRepo.upsertByRootPath.mockResolvedValue({
      id: 'project-1',
      name: 'Repo One',
      rootPath: 'C:\\repo-one',
      pathPattern: null,
      isDefault: false,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = makeReq({ workspace_root: 'C:\\repo-one' });
    const next = vi.fn();

    await projectDetectMiddleware(req, makeRes(), next);

    expect(mocks.projectsRepo.upsertByRootPath).toHaveBeenCalledWith('C:\\repo-one');
    expect(mocks.projectsRepo.ensureDefaultProject).not.toHaveBeenCalled();
    expect(req.projectId).toBe('project-1');
    expect(req.projectSource).toBe('body-hint');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('skips the default project when the authenticated user does not have access to it', async () => {
    mocks.projectsRepo.ensureDefaultProject.mockResolvedValue({
      id: 'default-project',
      name: 'Default Project',
      rootPath: 'default',
      pathPattern: null,
      isDefault: true,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mocks.projectMembersRepo.canAccessProject.mockResolvedValue(false);

    const req = makeReq({ messages: [] });
    req.user = {
      id: 'user-1',
      email: 'user@example.com',
      role: 'user',
      isApproved: true,
      isDisabled: false,
      accessAllProjects: false,
      accessAllModels: false,
      allowedModels: [],
      createdAt: new Date(),
      lastLoginAt: null,
    } as any;
    const next = vi.fn();

    await projectDetectMiddleware(req, makeRes(), next);

    expect(req.projectId).toBeUndefined();
    expect(req.projectSource).toBe('none');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects explicit project hints for projects the user cannot access', async () => {
    mocks.projectsRepo.findByRootPath.mockResolvedValue({
      id: 'project-2',
      name: 'Repo Two',
      rootPath: 'C:\\repo-two',
      pathPattern: null,
      isDefault: false,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mocks.projectMembersRepo.canAccessProject.mockResolvedValue(false);

    const req = makeReq({}, { 'x-project-root': 'C:\\repo-two' });
    req.user = {
      id: 'user-2',
      email: 'limited@example.com',
      role: 'user',
      isApproved: true,
      isDisabled: false,
      accessAllProjects: false,
      accessAllModels: false,
      allowedModels: [],
      createdAt: new Date(),
      lastLoginAt: null,
    } as any;
    const res = makeRes();
    const next = vi.fn();

    await projectDetectMiddleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('detects a project from the X-IC-Project-Name header when no root path is sent', async () => {
    mocks.projectsRepo.findByName.mockResolvedValue({
      id: 'project-named',
      name: 'intelligent-context',
      rootPath: 'C:\\src\\intelligent-context',
      pathPattern: null,
      isDefault: false,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = makeReq({ messages: [] }, { 'x-ic-project-name': 'intelligent-context' });
    const next = vi.fn();

    await projectDetectMiddleware(req, makeRes(), next);

    expect(mocks.projectsRepo.findByName).toHaveBeenCalledWith('intelligent-context');
    expect(mocks.projectsRepo.ensureDefaultProject).not.toHaveBeenCalled();
    expect(req.projectId).toBe('project-named');
    expect(req.projectSource).toBe('name-hint');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('falls through to the default project when the name hint matches nothing', async () => {
    mocks.projectsRepo.findByName.mockResolvedValue(undefined);
    mocks.projectsRepo.ensureDefaultProject.mockResolvedValue({
      id: 'default-project',
      name: 'Default Project',
      rootPath: 'default',
      pathPattern: null,
      isDefault: true,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = makeReq({ messages: [] }, { 'x-ic-project-name': 'unknown-workspace' });
    const next = vi.fn();

    await projectDetectMiddleware(req, makeRes(), next);

    expect(req.projectId).toBe('default-project');
    expect(req.projectSource).toBe('default');
  });

  it('records the IDE client identity reported via X-IC-* headers', async () => {
    mocks.projectsRepo.findByName.mockResolvedValue({
      id: 'project-named',
      name: 'intelligent-context',
      rootPath: 'C:\\src\\intelligent-context',
      pathPattern: null,
      isDefault: false,
      settings: '{}',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const req = makeReq(
      { messages: [] },
      {
        'user-agent': 'Visual Studio Code 1.104.0',
        'x-ic-project-name': 'intelligent-context',
        'x-ic-file': 'C:\\src\\intelligent-context\\src\\index.ts',
        'x-ic-branch': 'feat/vscode-provider',
      }
    );

    await projectDetectMiddleware(req, makeRes(), vi.fn());

    const client = getLastClientInfo();
    expect(client?.ide).toBe('VS Code');
    expect(client?.projectName).toBe('intelligent-context');
    expect(client?.resolvedProjectName).toBe('intelligent-context');
    expect(client?.file).toBe('C:\\src\\intelligent-context\\src\\index.ts');
    expect(client?.branch).toBe('feat/vscode-provider');
  });
});
function project(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    rootPath: `/srv/${id}`,
    pathPattern: null,
    isDefault: false,
    settings: '{}',
    createdAt: new Date(0),
    updatedAt: new Date(0),
    summarizationLastRun: null,
    analyzerLastRun: null,
    ...overrides,
  } as never;
}

describe('pathPatternMatches', () => {
  it('matches regexes case-insensitively against Windows and POSIX roots', () => {
    expect(pathPatternMatches('intelligent-context', ['C:\\Users\\Bob\\Intelligent-Context'])).toBe(true);
    expect(pathPatternMatches('intelligent-context[\\/]', ['/home/ann/src/intelligent-context'])).toBe(true);
    expect(pathPatternMatches('/src/billing/', ['D:\\src\\billing'])).toBe(true);
    expect(pathPatternMatches('other-repo', ['/home/ann/intelligent-context'])).toBe(false);
  });

  it('treats an invalid regex as a literal substring', () => {
    expect(pathPatternMatches('repo(', ['/x/repo(/y'])).toBe(true);
    expect(pathPatternMatches(null, ['/x'])).toBe(false);
  });
});

describe('rankProjectsForWorkspace', () => {
  it('ranks pattern over root path over name, and drops non-matches', () => {
    const projects = [
      project('by-name', { name: 'app' }),
      project('by-root', { rootPath: 'C:\\Work\\App' }),
      project('by-pattern', { pathPattern: 'work[\\/]app' }),
      project('unrelated', { pathPattern: 'billing' }),
    ];
    const ranked = rankProjectsForWorkspace(projects as never, 'c:/work/app');
    expect(ranked.map((m) => m.project.id)).toEqual(['by-pattern', 'by-root', 'by-name']);
    expect(ranked[0]!.reasons).toEqual(['path-pattern']);
  });

  it('prefers the more specific pattern', () => {
    const ranked = rankProjectsForWorkspace(
      [project('broad', { pathPattern: 'src' }), project('narrow', { pathPattern: 'src/payments-api' })] as never,
      '/home/ann/src/payments-api',
    );
    expect(ranked[0]!.project.id).toBe('narrow');
  });
});

describe('resolveRequestProject', () => {
  const shared = project('shared', { pathPattern: 'payments-api', rootPath: '/home/original-author/payments-api' });

  beforeEach(() => {
    mocks.projectsRepo.findByRootPath.mockReset().mockResolvedValue(undefined);
    mocks.projectsRepo.upsertByRootPath.mockReset();
    mocks.projectsRepo.ensureDefaultProject.mockReset().mockResolvedValue(project('default', { isDefault: true }));
    mocks.projectsRepo.findAll.mockReset().mockResolvedValue([shared]);
    mocks.projectsRepo.findAllForUser.mockReset().mockResolvedValue([shared]);
    mocks.projectsRepo.findByName.mockReset().mockResolvedValue(undefined);
    mocks.projectsRepo.findAllWithPathPatterns.mockReset().mockResolvedValue([]);
    mocks.projectsRepo.findAllWithPathPatternsForUser.mockReset().mockResolvedValue([]);
    mocks.projectMembersRepo.canAccessProject.mockReset().mockResolvedValue(true);
  });

  it("matches a colleague's checkout by pathPattern instead of creating a project", async () => {
    const result = await resolveRequestProject(makeReq({}, { 'x-project-root': 'C:\\Users\\Bob\\code\\payments-api' }));
    expect(result).toMatchObject({ kind: 'project', project: { id: 'shared' }, source: 'header-path-pattern' });
    expect(mocks.projectsRepo.upsertByRootPath).not.toHaveBeenCalled();
  });

  it('falls back to the default project without auto-creating when autoCreate is off', async () => {
    const result = await resolveRequestProject(
      makeReq({}, { 'x-project-root': '/home/bob/unknown-repo' }),
      { autoCreate: false },
    );
    expect(result).toMatchObject({ kind: 'project', project: { id: 'default' }, source: 'default' });
    expect(mocks.projectsRepo.upsertByRootPath).not.toHaveBeenCalled();
  });

  it('still auto-creates an unmatched root for the proxy', async () => {
    mocks.projectsRepo.upsertByRootPath.mockResolvedValue(project('new'));
    const result = await resolveRequestProject(makeReq({}, { 'x-project-root': '/home/bob/unknown-repo' }));
    expect(result).toMatchObject({ kind: 'project', project: { id: 'new' }, source: 'header' });
  });
});
