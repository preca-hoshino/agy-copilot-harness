const { SESSIONS_ANCHORS, WORKBENCH_ANCHORS, resolveAnchors } = require('./anchors');
const { markSnippet, reattachFooter } = require('./markers');
const { buildTrustedAuthAccessSnippet, buildWorkbenchAccountsOrderSnippet } = require('./snippets/accounts');
const { buildModePermissionsPickerSnippet } = require('./snippets/mode-permissions-picker');
const { buildSessionsPanelSnippet, buildSessionsSkipContributedSnippet } = require('./snippets/sessions-panel');
const {
  buildSessionsNewModeActionSnippet,
  buildSessionsNewModeViewItemSnippet,
  buildSessionsProviderSnippet,
  buildSessionsSubagentOpenerSnippet,
  buildSessionsSubagentTrackSnippet,
} = require('./snippets/sessions-provider');
const {
  buildLiveTurnStatsSnippet,
  buildLiveUsageProgressSnippet,
  buildSessionHistoryUsageSnippet,
} = require('./snippets/session-usage');
const { buildStatusBarTooltipSnippet } = require('./snippets/status-tooltip');
const {
  buildQuestionCarouselNotifySnippet,
  buildRemoteTerminalApprovalSnippet,
  buildTerminalApprovalSnippet,
} = require('./snippets/terminal-approval');
const {
  buildEditingActionNotifySnippet,
  buildEditorEditingSessionSnippet,
  buildExternalEditBaselineSnippet,
  buildLiveEditPillSnippet,
  buildSideChatSessionSnippet,
  buildSubagentReadOnlySnippet,
  buildSubagentSessionInputSnippet,
  buildWorkingSetDedupSnippet,
} = require('./snippets/working-set');

function insertSnippets(patch, insertions) {
  // Apply from right to left so the original anchor offsets stay valid.
  let next = patch.clean;
  for (const [offset, hook, snippet] of insertions.sort(([left], [right]) => right - left)) {
    next = next.slice(0, offset) + markSnippet(hook, patch.baseHash, snippet) + next.slice(offset);
  }
  return reattachFooter(patch, next);
}

function buildHookInsertions(matches, specs) {
  const insertions = [];
  const skipped = [];
  for (const { id, anchor, requires = [], build } of specs) {
    const missing = [anchor, ...requires].filter((name) => matches[name] === undefined);
    if (missing.length > 0) {
      skipped.push({ hook: id, missing });
      continue;
    }
    insertions.push([matches[anchor].end, id, build()]);
  }
  return { insertions, skipped };
}

// Each hook is independent: a VS Code release that moves one injection point only disables that hook.
function commonHookInsertions(matches) {
  return buildHookInsertions(matches, [
    {
      id: 'status-bar',
      anchor: 'statusBar',
      build: () => buildStatusBarTooltipSnippet('status bar tooltip'),
    },
    {
      id: 'trusted-auth',
      anchor: 'trustedAuth',
      build: () => buildTrustedAuthAccessSnippet('trusted auth'),
    },
    {
      id: 'terminal-approval',
      anchor: 'terminalApproval',
      requires: ['terminalInvocation', 'sessionType'],
      build: () =>
        buildTerminalApprovalSnippet(
          matches.terminalInvocation.groups,
          matches.sessionType.groups,
          matches.terminalApproval.groups,
        ),
    },
    {
      id: 'remote-terminal-approval',
      anchor: 'remoteTerminalApproval',
      requires: ['terminalInvocation', 'sessionType'],
      build: () =>
        buildRemoteTerminalApprovalSnippet(
          matches.remoteTerminalApproval.groups,
          matches.terminalInvocation.groups,
          matches.sessionType.groups,
        ),
    },
    {
      id: 'question-carousel-notify',
      anchor: 'questionCarouselNotify',
      requires: ['sessionType'],
      build: () =>
        buildQuestionCarouselNotifySnippet(matches.questionCarouselNotify.groups, matches.sessionType.groups),
    },
    {
      // VS Code 1.147 drops controller icons in transit; override even the cached terminal fallback on both the session model and row renderer.
      id: 'agent-session-icon',
      anchor: 'agentSessionIcon',
      build: () => {
        const { session } = matches.agentSessionIcon.groups;
        return `if(${session}.providerType==="antigravity")${session}={...${session},icon:{id:"antigravity-logo"}};`;
      },
    },
    {
      id: 'session-harness-icon',
      anchor: 'sessionHarnessIcon',
      build: () => {
        const { session, icon } = matches.sessionHarnessIcon.groups;
        return `if(${session}.providerType==="antigravity")${icon}={id:"antigravity-logo"};`;
      },
    },
    {
      // Use VS Code's native delegation gate; canDelegate still allows starting new Antigravity sessions.
      id: 'session-delegation',
      anchor: 'sessionDelegation',
      build: () => {
        const { type } = matches.sessionDelegation.groups;
        return `if(${type}==="antigravity")return false;`;
      },
    },
    {
      id: 'session-history-usage',
      anchor: 'sessionHistoryUsage',
      build: () => buildSessionHistoryUsageSnippet(),
    },
    {
      id: 'live-turn-stats',
      anchor: 'liveTurnStats',
      build: () => buildLiveTurnStatsSnippet(matches.liveTurnStats.groups),
    },
    {
      id: 'live-usage-progress',
      anchor: 'liveUsageProgress',
      requires: ['sessionType'],
      build: () => buildLiveUsageProgressSnippet(matches.liveUsageProgress.groups, matches.sessionType.groups),
    },
    {
      id: 'external-edit-baseline',
      anchor: 'externalEditBaseline',
      build: () => buildExternalEditBaselineSnippet(matches.externalEditBaseline.groups),
    },
    {
      id: 'live-edit-pill',
      anchor: 'liveEditPill',
      build: () => buildLiveEditPillSnippet(matches.liveEditPill.groups),
    },
    {
      id: 'working-set-dedup',
      anchor: 'workingSetDedup',
      build: () => buildWorkingSetDedupSnippet(matches.workingSetDedup.groups),
    },
    {
      id: 'editing-action-notify',
      anchor: 'editingActionNotify',
      build: () => buildEditingActionNotifySnippet(matches.editingActionNotify.groups),
    },
    {
      id: 'side-chat-session',
      anchor: 'sideChatSession',
      build: () => buildSideChatSessionSnippet(matches.sideChatSession.groups),
    },
    {
      id: 'subagent-read-only',
      anchor: 'subagentReadOnly',
      build: () => buildSubagentReadOnlySnippet(matches.subagentReadOnly.groups),
    },
    {
      id: 'subagent-session-input',
      anchor: 'subagentSessionInput',
      build: () => buildSubagentSessionInputSnippet(matches.subagentSessionInput.groups),
    },
    {
      id: 'editor-editing-session',
      anchor: 'editorEditingSession',
      build: () => buildEditorEditingSessionSnippet(matches.editorEditingSession.groups),
    },
    {
      id: 'mode-permissions-picker',
      anchor: 'modePermissionsPicker',
      build: () => buildModePermissionsPickerSnippet(matches.modePermissionsPicker.groups),
    },
  ]);
}

function patchSessions(patch) {
  if (!patch.ok) return patch;
  const resolved = resolveAnchors(patch.clean, SESSIONS_ANCHORS);
  if (resolved.errors.length > 0) {
    return { ok: false, reason: resolved.errors.join('; ') };
  }
  const { matches } = resolved;
  const {
    panel,
    panelMethod,
    panelDom,
    panelActions,
    chatStatus,
    contributed,
    sessionsModelHelpers,
    sessionsOptionPicker,
    sessionsChatInputPicker,
    sessionsNewModeViewItem,
    sessionsNewModeAction,
    sessionsDraftFactory,
    sessionsCacheItem,
    sessionsDefaultProvider,
    sessionsSubagentOpener,
    sessionsSubagentTrack,
  } = matches;

  const common = commonHookInsertions(matches);
  const insertions = [...common.insertions];
  const skipped = [...common.skipped];
  const skipHook = (hook, reason) => {
    skipped.push({ hook, missing: [], reason });
  };

  if (panel !== undefined && panelDom !== undefined && panelActions !== undefined && chatStatus !== undefined) {
    const ordered =
      (panelMethod === undefined || panelMethod.end <= panelDom.start) &&
      panelDom.end <= panelActions.start &&
      panelActions.end <= panel.start;
    if (ordered) {
      insertions.push([
        panel.start,
        'sessions-panel',
        buildSessionsPanelSnippet(panelDom.groups, panelActions.groups, chatStatus.groups),
      ]);
    } else {
      skipHook('sessions-panel', 'account panel helpers moved; expected insertion order no longer holds');
    }
  } else {
    skipHook('sessions-panel', 'account panel anchors not found');
  }

  if (contributed !== undefined) {
    insertions.push([contributed.end, 'sessions-contributed', buildSessionsSkipContributedSnippet()]);
  } else {
    skipHook('sessions-contributed', 'renderContributedSections anchor not found');
  }

  if (
    sessionsNewModeViewItem !== undefined &&
    sessionsOptionPicker !== undefined &&
    sessionsOptionPicker.end <= sessionsNewModeViewItem.start
  ) {
    insertions.push([
      sessionsNewModeViewItem.end,
      'sessions-new-mode-view-item',
      buildSessionsNewModeViewItemSnippet(
        sessionsNewModeViewItem.groups,
        sessionsOptionPicker.groups,
        sessionsChatInputPicker?.groups,
      ),
    ]);
  } else {
    skipHook('sessions-new-mode-view-item', 'mode picker anchors not found');
  }

  if (sessionsNewModeAction !== undefined && sessionsNewModeViewItem !== undefined) {
    insertions.push([
      sessionsNewModeAction.end,
      'sessions-new-mode-action',
      buildSessionsNewModeActionSnippet(
        sessionsNewModeAction.groups,
        sessionsNewModeViewItem.groups,
        sessionsChatInputPicker?.groups,
      ),
    ]);
  } else {
    skipHook('sessions-new-mode-action', 'mode picker action anchors not found');
  }

  const providerHelpersOrdered =
    sessionsDefaultProvider !== undefined &&
    sessionsDraftFactory !== undefined &&
    sessionsCacheItem !== undefined &&
    sessionsModelHelpers !== undefined &&
    sessionsDraftFactory.end <= sessionsDefaultProvider.start &&
    sessionsCacheItem.end <= sessionsDefaultProvider.start &&
    sessionsModelHelpers.end <= sessionsDefaultProvider.start;
  if (providerHelpersOrdered) {
    insertions.push([
      sessionsDefaultProvider.end,
      'sessions-antigravity-provider',
      buildSessionsProviderSnippet(
        sessionsDefaultProvider.groups,
        sessionsDraftFactory.groups,
        sessionsCacheItem.groups,
        sessionsModelHelpers.groups,
      ),
    ]);
  } else {
    skipHook(
      'sessions-antigravity-provider',
      sessionsDefaultProvider === undefined
        ? 'session provider registration anchor not found'
        : 'session provider helpers not found or moved after the provider factory',
    );
  }

  if (sessionsSubagentOpener !== undefined) {
    insertions.push([
      sessionsSubagentOpener.end,
      'sessions-subagent-opener',
      buildSessionsSubagentOpenerSnippet(sessionsSubagentOpener.groups),
    ]);
  } else {
    skipHook('sessions-subagent-opener', 'subagent opener anchor not found');
  }

  if (sessionsSubagentTrack !== undefined && sessionsSubagentOpener !== undefined) {
    insertions.push([
      sessionsSubagentTrack.end,
      'sessions-subagent-track',
      buildSessionsSubagentTrackSnippet(sessionsSubagentTrack.groups, sessionsSubagentOpener.groups),
    ]);
  } else {
    skipHook('sessions-subagent-track', 'subagent track anchors not found');
  }

  const content = insertSnippets(patch, insertions);
  return { ok: true, content, skipped };
}

function patchWorkbench(patch) {
  if (!patch.ok) return patch;
  const resolved = resolveAnchors(patch.clean, WORKBENCH_ANCHORS);
  if (resolved.errors.length > 0) {
    return { ok: false, reason: resolved.errors.join('; ') };
  }
  const { matches } = resolved;
  const common = commonHookInsertions(matches);
  const insertions = [...common.insertions];
  const skipped = [...common.skipped];
  if (matches.accounts !== undefined) {
    insertions.push([matches.accounts.end, 'accounts-order', buildWorkbenchAccountsOrderSnippet(matches.accounts.groups)]);
  } else {
    skipped.push({ hook: 'accounts-order', missing: ['accounts'] });
  }
  const content = insertSnippets(patch, insertions);
  return { ok: true, content, skipped };
}

module.exports = { patchSessions, patchWorkbench };
