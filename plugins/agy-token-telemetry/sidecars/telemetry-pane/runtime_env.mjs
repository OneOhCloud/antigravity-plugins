/**
 * @fileoverview Host locale detection, stat-cached shell startup file scanner
 * (`AGY_CLI_*`), and runtime configuration collector backed by `model_catalog`.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getModelCatalog } from './model_catalog.mjs';
import { getGeminiRootDir, readJsonFileSafe } from './sqlite_engine.mjs';

const FILE_STAT_TTL_MS = 10_000;
const SHELL_PROFILE_FILES = Object.freeze([
  '.zshenv',
  '.zprofile',
  '.zshrc',
  '.bashrc',
  '.bash_profile',
]);

const parsedFileCache = new Map();

function readCachedFile(filePath, parserFn) {
  const now = Date.now();
  const cached = parsedFileCache.get(filePath);
  if (cached && now - cached.checkedAtMs < FILE_STAT_TTL_MS) {
    return cached.data;
  }
  if (!existsSync(filePath)) {
    parsedFileCache.set(filePath, {
      checkedAtMs: now,
      mtimeMs: -1,
      size: -1,
      data: null,
    });
    return null;
  }
  try {
    const st = statSync(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      cached.checkedAtMs = now;
      return cached.data;
    }
    const data = parserFn(filePath);
    parsedFileCache.set(filePath, {
      checkedAtMs: now,
      mtimeMs: st.mtimeMs,
      size: st.size,
      data,
    });
    return data;
  } catch {
    return null;
  }
}

function parseShellProfileAgyEnv(fullPath, fileName) {
  const defs = {};
  const content = readFileSync(fullPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?(AGY_CLI_[A-Z0-9_]+)\s*=\s*(.+)$/);
    if (!match) continue;
    const varName = match[1];
    const rawVal = match[2].trim().replace(/^['"]|['"]$/g, '');
    defs[varName] = { value: rawVal, sourceFile: `~/${fileName}` };
  }
  return defs;
}

function scanShellStartupFilesForAgyEnv(homeDirPath) {
  const shellDefinitions = {};
  for (const fileName of SHELL_PROFILE_FILES) {
    const fullPath = join(homeDirPath, fileName);
    const defs = readCachedFile(fullPath, (p) =>
      parseShellProfileAgyEnv(p, fileName)
    );
    if (defs) {
      Object.assign(shellDefinitions, defs);
    }
  }
  return shellDefinitions;
}

export function detectHostLocale(env = process.env) {
  const candidates = [];
  if (env.ANTIGRAVITY_LOCALE) candidates.push(String(env.ANTIGRAVITY_LOCALE));
  if (env.AGY_LOCALE) candidates.push(String(env.AGY_LOCALE));

  if (env.VSCODE_NLS_CONFIG) {
    try {
      const nls = JSON.parse(env.VSCODE_NLS_CONFIG);
      if (nls.locale) candidates.push(String(nls.locale));
      if (nls.userLocale) candidates.push(String(nls.userLocale));
      if (nls.osLocale) candidates.push(String(nls.osLocale));
    } catch {
      // Ignore malformed VSCODE_NLS_CONFIG
    }
  }

  if (env.LC_ALL) candidates.push(String(env.LC_ALL));
  if (env.LC_MESSAGES) candidates.push(String(env.LC_MESSAGES));
  if (env.LANG) candidates.push(String(env.LANG));

  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (intlLocale) candidates.push(String(intlLocale));
  } catch {
    // Ignore Intl errors
  }

  for (const raw of candidates) {
    const cleaned = raw.trim().toLowerCase();
    if (
      !cleaned ||
      cleaned === 'c' ||
      cleaned === 'posix' ||
      cleaned.startsWith('c.')
    ) {
      continue;
    }
    if (cleaned.startsWith('zh')) {
      return { hostLocale: 'zh-CN', hostLocaleRaw: raw.trim() };
    }
    if (cleaned.startsWith('en')) {
      return { hostLocale: 'en', hostLocaleRaw: raw.trim() };
    }
  }

  return { hostLocale: 'en', hostLocaleRaw: candidates[0] || 'en-US' };
}

export async function collectRuntimeEnvironment({
  homeDirPath = homedir(),
  env = process.env,
} = {}) {
  const geminiRoot = getGeminiRootDir(homeDirPath);
  const cliSettingsPath = join(geminiRoot, 'antigravity-cli', 'settings.json');
  const globalConfigPath = join(geminiRoot, 'config', 'config.json');

  const cliSettings = readCachedFile(cliSettingsPath, readJsonFileSafe) || {};
  const globalConfig = readCachedFile(globalConfigPath, readJsonFileSafe) || {};
  const userSettings = globalConfig.userSettings || {};
  const localeInfo = detectHostLocale(env);

  const shellDefs = scanShellStartupFilesForAgyEnv(homeDirPath);
  const processAutoCompact = env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
  const shellAutoCompact = shellDefs.AGY_CLI_AUTO_COMPACT_OVERRIDE;

  let autoCompactValue = null;
  let autoCompactSource = '未设置 (默认自动压缩策略)';
  let autoCompactSourceType = 'unset';
  let autoCompactSourceFile = '';
  if (processAutoCompact !== undefined && processAutoCompact !== '') {
    autoCompactValue = String(processAutoCompact);
    autoCompactSource = '进程环境变量 (process.env)';
    autoCompactSourceType = 'process_env';
  } else if (shellAutoCompact) {
    autoCompactValue = shellAutoCompact.value;
    autoCompactSource = `Shell 配置文件 (${shellAutoCompact.sourceFile})`;
    autoCompactSourceType = 'shell_profile';
    autoCompactSourceFile = shellAutoCompact.sourceFile;
  }

  const activeAgyCliEnvVars = {};
  for (const [key, val] of Object.entries(env)) {
    if (key.startsWith('AGY_CLI_') && val !== undefined) {
      activeAgyCliEnvVars[key] = { value: String(val), source: 'process.env' };
    }
  }
  for (const [key, info] of Object.entries(shellDefs)) {
    if (!activeAgyCliEnvVars[key]) {
      activeAgyCliEnvVars[key] = { value: info.value, source: info.sourceFile };
    }
  }

  const configuredContextWindow =
    cliSettings.contextWindow !== undefined && cliSettings.contextWindow !== null
      ? String(cliSettings.contextWindow)
      : null;

  const catalog = await getModelCatalog({ env });
  const clientModelConfigs = Array.isArray(catalog?.clientModelConfigs)
    ? catalog.clientModelConfigs
    : [];

  return {
    hostLocale: localeInfo.hostLocale,
    hostLocaleRaw: localeInfo.hostLocaleRaw,
    autoCompactOverride: {
      envKey: 'AGY_CLI_AUTO_COMPACT_OVERRIDE',
      isSet: autoCompactValue !== null,
      value: autoCompactValue,
      envValue: autoCompactValue,
      displayValue:
        autoCompactValue !== null ? autoCompactValue : '未设置 (默认开启)',
      source: autoCompactSource,
      sourceType: autoCompactSourceType,
      sourceFile: autoCompactSourceFile,
    },
    contextWindowConfig: {
      settingKey: 'contextWindow',
      isExplicitlySet: configuredContextWindow !== null,
      configuredValue: configuredContextWindow,
      displayValue:
        configuredContextWindow !== null
          ? configuredContextWindow
          : '未显式指定 (跟随模型默认窗口)',
      settingsFilePath: '~/.gemini/antigravity-cli/settings.json',
    },
    cliSettingsSummary: {
      model: String(cliSettings.model || '未设置'),
      agentMode: String(cliSettings.agentMode || '未设置'),
      toolPermission: String(cliSettings.toolPermission || '未设置'),
      artifactReviewMode: String(cliSettings.artifactReviewMode || '未设置'),
      colorScheme: String(cliSettings.colorScheme || '未设置'),
      allowNonWorkspaceAccess: Boolean(cliSettings.allowNonWorkspaceAccess),
    },
    appSettingsSummary: {
      permissionPreset: String(userSettings.permissionPreset || '未设置'),
      autoExecutionPolicy: String(userSettings.autoExecutionPolicy || '未设置'),
      artifactReviewMode: String(userSettings.artifactReviewMode || '未设置'),
      themeMode: String(userSettings.themeMode || '未设置'),
      enableTerminalSandbox: Boolean(userSettings.enableTerminalSandbox),
    },
    activeAgyCliEnvVars,
    clientModelConfigs,
  };
}
