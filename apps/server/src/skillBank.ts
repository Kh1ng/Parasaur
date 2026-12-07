/**
 * Versioned skill bank on the central node (issue #964, parent #963).
 *
 * A skill is authored and installed ONCE here and bound to any backend on any
 * node without touching that provider's own configuration. The bank lives on
 * the central node only, per the central/worker contract in #938.
 *
 * Durability follows `apps/server/src/projectCatalog.ts`'s established
 * pattern rather than inventing a new one: atomic temp-file + rename on
 * write, schema-validated on read with a clear error naming the file and the
 * problem on a malformed file -- never a silent empty bank.
 *
 * Versions coexist: `putSkill` upserts one (id, version) record; reads
 * resolve to the newest version unless a version is named explicitly. A skill
 * with live bindings (tracked here as `bindings[skillId]`, populated by #965)
 * cannot be deleted -- deletion is refused with the binding labels, never
 * silently orphaned.
 */

import { bindingLabel, bindingVersion, isBinding, parseSkillSelections } from './skillSelections.js';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import type { Skill, SkillAudience, SkillBankFile, SkillBindingSource, SkillSummary, SkillSelection } from '@git-agent-harness/contracts';

function bankPath(): string {
  return process.env.PARASAUR_SKILL_BANK_PATH
    || resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'gah/skills.json');
}

function emptyBank(): SkillBankFile {
  return { skills: [], bindings: {}, bindingOverrides: [] };
}

function readBank(): SkillBankFile {
  const path = bankPath();
  if (!existsSync(path)) return emptyBank();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(
      `Invalid skill bank at ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (
    typeof parsed !== 'object'
    || parsed === null
    || !Array.isArray((parsed as { skills?: unknown }).skills)
  ) {
    throw new Error(`Invalid skill bank at ${path}: expected an object with a "skills" array`);
  }
  const skills = (parsed as { skills: unknown[] }).skills;
  for (const [index, skill] of skills.entries()) {
    if (typeof skill !== 'object' || skill === null || Array.isArray(skill)) {
      throw new Error(`Invalid skill bank at ${path}: skills[${index}] must be an object`);
    }
    const record = skill as Record<string, unknown>;
    for (const field of ['id', 'version', 'displayName', 'description', 'content', 'source'] as const) {
      if (typeof record[field] !== 'string') {
        throw new Error(`Invalid skill bank at ${path}: skills[${index}].${field} must be a string`);
      }
    }
    if (!Array.isArray(record.backends)) {
      throw new Error(`Invalid skill bank at ${path}: skills[${index}].backends must be an array`);
    }
    for (const [backendIndex, backend] of record.backends.entries()) {
      if (typeof backend !== 'string') {
        throw new Error(
          `Invalid skill bank at ${path}: skills[${index}].backends[${backendIndex}] must be a string`
        );
      }
    }
    for (const field of ['createdAt', 'updatedAt'] as const) {
      if (typeof record[field] !== 'number' || !Number.isFinite(record[field])) {
        throw new Error(`Invalid skill bank at ${path}: skills[${index}].${field} must be a finite number`);
      }
    }
    if (record.audience !== undefined && !parseSkillAudience(record.audience)) {
      throw new Error(
        `Invalid skill bank at ${path}: skills[${index}].audience must be 'manager', 'worker', or 'both'`
      );
    }
  }

  const bindings = (parsed as { bindings?: unknown }).bindings;
  if (typeof bindings !== 'object' || bindings === null || Array.isArray(bindings)) {
    throw new Error(`Invalid skill bank at ${path}: bindings must be an object`);
  }
  for (const [skillId, labels] of Object.entries(bindings)) {
    if (!Array.isArray(labels)) {
      throw new Error(`Invalid skill bank at ${path}: bindings.${skillId} must be an array`);
    }
    for (const [labelIndex, label] of labels.entries()) {
      if (!isBinding(label)) {
        throw new Error(
          `Invalid skill bank at ${path}: bindings.${skillId}[${labelIndex}] must be a binding label or versioned binding`
        );
      }
    }
  }

  const rawOverrides = (parsed as { bindingOverrides?: unknown }).bindingOverrides;
  const bindingOverrides = rawOverrides === undefined
    ? [...new Set(Object.values(bindings).flat().map(bindingLabel))]
    : rawOverrides;
  if (!Array.isArray(bindingOverrides)) {
    throw new Error(`Invalid skill bank at ${path}: bindingOverrides must be an array`);
  }
  for (const [index, label] of bindingOverrides.entries()) {
    if (typeof label !== 'string') {
      throw new Error(`Invalid skill bank at ${path}: bindingOverrides[${index}] must be a string`);
    }
  }

  return {
    skills: skills as Skill[],
    bindings: bindings as SkillBankFile['bindings'],
    bindingOverrides: bindingOverrides as string[]
  };
}

function writeBank(file: SkillBankFile): void {
  const path = bankPath();
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(temporaryPath, path);
}

function newestVersion(a: Skill, b: Skill): number {
  const parse = (version: string) => {
    const withoutBuild = version.split('+', 1)[0];
    const separator = withoutBuild.indexOf('-');
    const core = separator >= 0 ? withoutBuild.slice(0, separator) : withoutBuild;
    const parts = core.split('.');
    if (parts.some((part) => !/^\d+$/.test(part))) return null;
    return {
      core: parts.map((part) => Number.parseInt(part, 10)),
      prerelease: separator >= 0 ? withoutBuild.slice(separator + 1).split('.') : null
    };
  };
  const aParsed = parse(a.version);
  const bParsed = parse(b.version);
  if (!aParsed || !bParsed) return a.version.localeCompare(b.version);

  for (let index = 0; index < Math.max(aParsed.core.length, bParsed.core.length); index++) {
    const aNum = aParsed.core[index] ?? 0;
    const bNum = bParsed.core[index] ?? 0;
    if (aNum !== bNum) return aNum > bNum ? 1 : -1;
  }

  if (aParsed.prerelease === null && bParsed.prerelease !== null) return 1;
  if (aParsed.prerelease !== null && bParsed.prerelease === null) return -1;
  if (aParsed.prerelease && bParsed.prerelease) {
    for (let index = 0; index < Math.min(aParsed.prerelease.length, bParsed.prerelease.length); index++) {
      const aPart = aParsed.prerelease[index];
      const bPart = bParsed.prerelease[index];
      if (aPart === bPart) continue;
      const aNumeric = /^\d+$/.test(aPart);
      const bNumeric = /^\d+$/.test(bPart);
      if (aNumeric && bNumeric) return Number(aPart) > Number(bPart) ? 1 : -1;
      if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
      return aPart > bPart ? 1 : -1;
    }
    if (aParsed.prerelease.length !== bParsed.prerelease.length) {
      return aParsed.prerelease.length > bParsed.prerelease.length ? 1 : -1;
    }
  }
  return a.version.localeCompare(b.version);
}

/** Every versioned record, newest-first within each id. */
export function listSkills(): Skill[] {
  const { skills } = readBank();
  return [...skills].sort((a, b) => {
    if (a.id !== b.id) return a.id.localeCompare(b.id);
    return newestVersion(b, a);
  });
}

/** Resolve one skill: the newest version unless a version is named. */
export function getSkill(id: string, version?: string): Skill | null {
  const candidates = listSkills().filter((skill) => skill.id === id);
  if (candidates.length === 0) return null;
  if (version) return candidates.find((skill) => skill.version === version) ?? null;
  return candidates[0];
}

/** Upsert one (id, version) record. Other versions of the same id survive. */
export function putSkill(skill: Skill): Skill {
  const file = readBank();
  const index = file.skills.findIndex(
    (existing) => existing.id === skill.id && existing.version === skill.version
  );
  if (index >= 0) file.skills[index] = skill;
  else file.skills.push(skill);
  writeBank(file);
  return skill;
}

/** Bind a skill id to a backend instance label (#965 populates these). */
export function addBinding(skillId: string, label: string): void {
  const file = readBank();
  const bindings = file.bindings[skillId] ?? [];
  if (bindings.some((binding) => bindingLabel(binding) === label)) return;
  bindings.push(label);
  file.bindings[skillId] = bindings;
  writeBank(file);
}

/** Remove a binding label. */
export function removeBinding(skillId: string, label: string): void {
  const file = readBank();
  const bindings = file.bindings[skillId] ?? [];
  const next = bindings.filter((existing) => bindingLabel(existing) !== label);
  if (next.length === bindings.length) return;
  file.bindings[skillId] = next;
  writeBank(file);
}

export function listBindings(skillId: string): string[] {
  return (readBank().bindings[skillId] ?? []).map(bindingLabel);
}

const SKILL_CAPABLE_BACKENDS = new Set([
  'agy', 'claude', 'codex', 'hermes', 'openhands', 'opencode', 'vibe'
]);

/** Which surface a resolution serves: the manager chat or a dispatched
 * worker job (issue #1730). */
export type SkillResolutionRole = 'manager' | 'worker';

export function parseSkillResolutionRole(value: unknown): SkillResolutionRole | null {
  return value === 'manager' || value === 'worker' ? value : null;
}

/** Who may receive a skill. The default 'both' applies to records written
 * before the audience field existed (#1730). */
export function parseSkillAudience(value: unknown): SkillAudience | null {
  return value === 'manager' || value === 'worker' || value === 'both' ? value : null;
}

/** The built-in manager skill is manager-only even in banks, caches and
 * server responses that predate the audience field (#1730). */
export const MANAGER_SKILL_ID = 'gah-manager';

export function isManagerOnlySkill(skill: Pick<Skill, 'id' | 'audience'>): boolean {
  return skill.id === MANAGER_SKILL_ID || (skill.audience ?? 'both') === 'manager';
}

/** Audience filter applied after label resolution: a role never receives
 * another role's skills, whatever label scope they are bound at (#1730).
 * A null role (status views, the bindings UI) applies no filter. */
export function skillAllowedForRole(
  skill: Pick<Skill, 'id' | 'audience'>,
  role: SkillResolutionRole | null
): boolean {
  if (role === null) return true;
  if (isManagerOnlySkill(skill)) return role === 'manager';
  const audience = skill.audience ?? 'both';
  return audience === 'both' || audience === role;
}

interface SkillBindingScope {
  instance?: string | null;
  sessionId?: string | null;
  role?: SkillResolutionRole | null;
}

function targetLabel(backend: string, instance?: string | null): string {
  return instance ? `instance:${instance}` : `backend:${backend}`;
}

function profileLabel(profile: string, target: string): string {
  return `profile:${profile}:${target}`;
}

function sessionLabel(profile: string, sessionId: string | null | undefined, target: string): string | null {
  return sessionId && sessionId !== 'default' ? `session:${profile}:${sessionId}:${target}` : null;
}

function scopedLabel(profile: string, target: string, sessionId?: string | null): string {
  return sessionLabel(profile, sessionId, target) ?? profileLabel(profile, target);
}

function newestSkills(skills: Skill[]): Skill[] {
  const newest = new Map<string, Skill>();
  for (const skill of skills) {
    const current = newest.get(skill.id);
    if (!current || newestVersion(skill, current) > 0) newest.set(skill.id, skill);
  }
  return [...newest.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function compatible(skill: Skill, backend: string): boolean {
  return skill.backends.length === 0 || skill.backends.includes(backend);
}

function selectedLabel(
  file: SkillBankFile,
  profile: string,
  backend: string,
  scope: SkillBindingScope
): { label: string; source: SkillBindingSource } {
  const backendTarget = targetLabel(backend);
  const instanceTarget = scope.instance ? targetLabel(backend, scope.instance) : null;
  const labels: { label: string | null; source: SkillBindingSource }[] = [
    { label: instanceTarget ? sessionLabel(profile, scope.sessionId, instanceTarget) : null, source: 'session' },
    { label: sessionLabel(profile, scope.sessionId, backendTarget), source: 'session' },
    { label: instanceTarget ? profileLabel(profile, instanceTarget) : null, source: 'profile' },
    { label: profileLabel(profile, backendTarget), source: 'profile' },
    { label: instanceTarget, source: 'canonical' },
    { label: backendTarget, source: 'canonical' }
  ];
  const selected = labels.find((candidate) => candidate.label !== null && file.bindingOverrides.includes(candidate.label));
  return selected?.label
    ? { label: selected.label, source: selected.source }
    : { label: backendTarget, source: 'canonical' };
}

/** Resolve the nearest chat, project, or backend skill set to exact versions.
 *  `scope.role` then filters by skill audience, so a role never receives
 *  another role's skills whatever label scope they are bound at (#1730). */
export function resolveSkillBindings(
  profile: string,
  backend: string,
  scope: SkillBindingScope = {}
): import('@git-agent-harness/contracts').SkillResolution {
  const file = readBank();
  const selected = selectedLabel(file, profile, backend, scope);
  const available = new Map(newestSkills(file.skills).map((skill) => [skill.id, skill]));
  const selectedIds = Object.entries(file.bindings)
    .filter(([, labels]) => labels.some((binding) => bindingLabel(binding) === selected.label))
    .map(([id]) => id);
  const skills = selectedIds.map((id) => {
    const binding = file.bindings[id].find((binding) => bindingLabel(binding) === selected.label)!;
    const version = bindingVersion(binding);
    const skill = version === undefined ? available.get(id) : file.skills.find((skill) => skill.id === id && skill.version === version);
    if (!skill) throw new Error(`Bound skill '${id}' does not exist in the central bank`);
    return skill;
  }).sort((a, b) => a.id.localeCompare(b.id));
  for (const skill of skills) {
    if (!compatible(skill, backend)) {
      throw new Error(`Skill '${skill.id}' does not support backend '${backend}'`);
    }
  }
  const role = scope.role ?? null;
  return {
    profile,
    backend,
    instance: scope.instance ?? null,
    sessionId: scope.sessionId && scope.sessionId !== 'default' ? scope.sessionId : null,
    source: selected.source,
    skills: skills.filter((skill) => skillAllowedForRole(skill, role))
  };
}

/** Replace one chat or project set. An empty array is an intentional override. */
export function setSkillBindings(
  profile: string,
  backend: string,
  skillIds: (string | SkillSelection)[],
  scope: SkillBindingScope = {}
): void {
  const file = readBank();
  const label = scopedLabel(profile, targetLabel(backend, scope.instance), scope.sessionId);
  const selections = parseSkillSelections(skillIds);
  const available = new Map(newestSkills(file.skills).map((skill) => [skill.id, skill]));
  for (const { id, version } of selections) {
    const skill = version === undefined ? available.get(id) : file.skills.find((skill) => skill.id === id && skill.version === version);
    if (!skill) throw new Error(`Skill '${id}' does not exist in the central bank`);
    if (!compatible(skill, backend)) {
      throw new Error(`Skill '${id}' does not support backend '${backend}'`);
    }
  }
  for (const labels of Object.values(file.bindings)) {
    const index = labels.findIndex((binding) => bindingLabel(binding) === label);
    if (index >= 0) labels.splice(index, 1);
  }
  for (const { id, version } of selections) {
    (file.bindings[id] ??= []).push(version === undefined ? label : { label, version });
  }
  if (!file.bindingOverrides.includes(label)) file.bindingOverrides.push(label);
  writeBank(file);
}

export function clearSkillBindings(
  profile: string,
  backend: string,
  scope: SkillBindingScope = {}
): void {
  const file = readBank();
  const label = scopedLabel(profile, targetLabel(backend, scope.instance), scope.sessionId);
  for (const labels of Object.values(file.bindings)) {
    const index = labels.findIndex((binding) => bindingLabel(binding) === label);
    if (index >= 0) labels.splice(index, 1);
  }
  file.bindingOverrides = file.bindingOverrides.filter((existing) => existing !== label);
  writeBank(file);
}

/** Add one inherited default without replacing operator-added bindings. */
export function addCanonicalSkillBinding(skillId: string, backend: string): void {
  const file = readBank();
  const label = targetLabel(backend);
  const bindings = file.bindings[skillId] ?? [];
  let changed = false;
  if (!bindings.some((binding) => bindingLabel(binding) === label)) {
    bindings.push(label);
    file.bindings[skillId] = bindings;
    changed = true;
  }
  if (!file.bindingOverrides.includes(label)) {
    file.bindingOverrides.push(label);
    changed = true;
  }
  if (changed) writeBank(file);
}

/** Mark every existing version of a skill id with `audience`, idempotently.
 *  Content, versions and bindings are untouched, so a version-pinned binding
 *  keeps its pin. Used to mark the built-in manager skill manager-only on
 *  banks written before the audience field existed (#1730). */
export function ensureSkillAudience(skillId: string, audience: SkillAudience): void {
  const file = readBank();
  let changed = false;
  for (const skill of file.skills) {
    if (skill.id === skillId && (skill.audience ?? 'both') !== audience) {
      skill.audience = audience;
      changed = true;
    }
  }
  if (changed) writeBank(file);
}

export function skillBindingSummary(
  profile: string,
  backend: string,
  scope: SkillBindingScope & { observedSkills?: { id: string; version: string }[] | null } = {}
): import('@git-agent-harness/contracts').SkillBindingSummary {
  const resolution = resolveSkillBindings(profile, backend, scope);
  const available = newestSkills(listSkills()).map((skill) => resolution.skills.find((bound) => bound.id === skill.id) ?? skill).filter((skill) => compatible(skill, backend));
  return {
    profile,
    backend,
    instance: resolution.instance,
    sessionId: resolution.sessionId,
    source: resolution.source,
    supported: SKILL_CAPABLE_BACKENDS.has(backend),
    selectedIds: resolution.skills.map((skill) => skill.id),
    observedSkills: scope.observedSkills ?? null,
    skills: available.map((skill) => ({
      id: skill.id,
      version: skill.version,
      displayName: skill.displayName,
      description: skill.description,
      backends: skill.backends,
      audience: skill.audience ?? 'both',
      source: skill.source,
      bound: listBindings(skill.id).length > 0
    }))
  };
}

/** Delete every version of a skill id. Refused (with the binding labels) when
 * the skill is still bound -- otherwise the bound backend would silently
 * resolve to nothing (issue #964 AC7). */
export function deleteSkill(id: string): Skill[] {
  const file = readBank();
  const bindings = file.bindings[id] ?? [];
  if (bindings.length > 0) {
    throw new Error(
      `Cannot delete skill '${id}': it is still bound to ${bindings.map(bindingLabel).join(', ')}; unbind first`
    );
  }
  const remaining = file.skills.filter((skill) => skill.id !== id);
  const removed = file.skills.filter((skill) => skill.id === id);
  if (remaining.length !== file.skills.length) {
    writeBank({ ...file, skills: remaining });
  }
  return removed;
}

/** Seed the bank from the repo's docs (issue #964 AC5): the one skill that
 * exists today becomes a first-class record. Idempotent -- never overwrites a
 * manually-edited version. Returns the seeded record, or null if already
 * present or the source doc is missing. */
export function seedSkillFromDocs(
  docsPath: string,
  sourceLabel: string,
  skillId: string,
  version: string,
  displayName: string,
  description: string,
  backends: string[],
  audience: SkillAudience = 'both'
): Skill | null {
  if (!existsSync(docsPath)) return null;
  if (getSkill(skillId, version)) return null;
  const content = readFileSync(docsPath, 'utf8');
  const now = Date.now();
  return putSkill({
    id: skillId,
    version,
    displayName,
    description,
    content,
    backends,
    audience,
    source: sourceLabel,
    createdAt: now,
    updatedAt: now
  });
}

/** `listSkills()` plus the bound flag, for API consumers that don't need the
 * full content. */
export function listSkillSummaries(): SkillSummary[] {
  return listSkills().map((skill) => ({
    id: skill.id,
    version: skill.version,
    displayName: skill.displayName,
    description: skill.description,
    backends: skill.backends,
    audience: skill.audience ?? 'both',
    source: skill.source,
    bound: listBindings(skill.id).length > 0
  }));
}
