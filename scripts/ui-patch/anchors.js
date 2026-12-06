// Match the surrounding code, not minifier-generated helper names, and capture the names used by the snippets.
const COMMON_ANCHORS = {
  statusBar: [
    /let r=[$\w]+\(n\)\?\{markdown:n,markdownNotSupportedFallback:void 0\}:n;(?=this\.hover\?this\.hover\.update\(r,i\):this\.hover=this\._register\(this\.hoverService\.setupManagedHover\(this\.hoverDelegate,this\.container,r,i\)\))/g,
    'status bar tooltip',
    { required: true },
  ],
  trustedAuth: [
    'readAllowedExtensions(e,t){let i=[];try{let a=this._storageService.get(`${e}-${t}`,-1);a&&(i=JSON.parse(a))}catch{}let n=this._productService.trustedExtensionAuthAccess,r=Array.isArray(n)?n:typeof n=="object"?n[e]??[]:[];',
    'AuthenticationAccessService.readAllowedExtensions',
    { required: true },
  ],
  sessionHarnessIcon: [
    /\brenderHarness\((?<session>[$\w]+),(?<template>[$\w]+)\)\{let (?<provider>[$\w]+)=[$\w]+\(\k<session>\.providerType\),(?<icon>[$\w]+)=\k<provider>\?[$\w]+\(\k<provider>\):\k<session>\.icon;(?=\k<template>\.harnessIcon\.className=`agent-session-harness-icon \$\{[$\w]+\.asClassName\(\k<icon>\)\}`)/g,
    'AgentSessionRenderer.renderHarness provider icon',
    { required: true },
  ],
  agentSessionIcon: [
    /\btoAgentSession\((?<session>[$\w]+)\)\{(?=return\{\.\.\.\k<session>,children:\k<session>\.children\?\.map\([$\w]+=>this\.toAgentSession\([$\w]+\)\),isArchived:\(\)=>this\.isArchived\(\k<session>\))/g,
    'AgentSessionsModel.toAgentSession provider icon',
    { required: true },
  ],
  sessionDelegation: [
    /\bsupportsDelegationForSessionType\((?<type>[$\w]+)\)\{(?=return this\._contributions\.get\(\k<type>\)\?\.contribution\?\.supportsDelegation!==!1\})/g,
    'ChatSessionsService.supportsDelegationForSessionType',
    { required: true },
  ],
  terminalApproval: [
    [
      // Capture every variable the injected snippet uses; VS Code renames these between releases (1.149 renamed the response variable).
      /let\{progress:(?<progress>[$\w]+),chatSession:(?<chatSession>[$\w]+),isSubagent:(?<isSubagent>[$\w]+)\}=[$\w]+,(?<parts>[$\w]+)=\[\],(?<response>[$\w]+)=\k<chatSession>\?\.getRequests\(\)\.find\((?<findRequest>[$\w]+)=>\k<findRequest>\.id===(?<requestId>[$\w]+)\)\?\.response;for\(let (?<item>[$\w]+) of (?<items>[$\w]+)\)\{let\[(?<progressItem>[$\w]+),(?<editItem>[$\w]+)\]=Array\.isArray\(\k<item>\)\?\k<item>:\[\k<item>\];(?=if\(\k<progressItem>\.kind==="externalEdits"\))/g,
    ],
    'MainThreadChatAgents2.$handleProgressChunk terminal approval',
  ],
  remoteTerminalApproval: [
    /let (?<slice>[$\w]+)=[$\w]+\.slice\([$\w]+\);(?=for\(let (?<item>[$\w]+) of \k<slice>\)(?<session>[$\w]+)\?\.acceptResponseProgress\((?<req>[$\w]+),\k<item>,void 0,(?<silent>[$\w]+)\))/g,
    'ChatService.trackRemoteSession terminal approval',
  ],
  questionCarouselNotify: [
    /\bnotifyQuestionCarouselAnswer\((?<reqId>[$\w]+),(?<resolveId>[$\w]+),(?<answers>[$\w]+)\)\{this\._onDidReceiveQuestionCarouselAnswer\.fire\(\{requestId:\k<reqId>,resolveId:\k<resolveId>,answers:\k<answers>\}\)(?=\})/g,
    'ChatService.notifyQuestionCarouselAnswer antigravity bridge',
  ],
  terminalInvocation: [
    /source:(?<source>[A-Za-z_$][\w$]*)\.External,displayName:e\.toolName,modelDescription:e\.toolName\},r=new (?<invocation>[A-Za-z_$][\w$]*)\(\{invocationMessage:e\.invocationMessage,pastTenseMessage:e\.pastTenseMessage,toolSpecificData:e\.toolSpecificData\}/g,
    'external tool invocation constructor and source',
  ],
  sessionType: [
    /\bfunction (?<sessionType>[A-Za-z_$][\w$]*)\((?<uri>[$\w]+)\)\{return \k<uri>\.scheme===[$\w]+\.vscodeChatEditor\?(?<defaultType>[$\w]+):\k<uri>\.scheme===[$\w]+\.scheme\?\k<uri>\.authority\|\|\k<defaultType>:\k<uri>\.scheme\}/g,
    'chat session URI type helper',
  ],
  terminalAnswer: ['this._proxy.$handleQuestionCarouselAnswer(', 'question carousel answer handler'],
  sessionHistoryUsage: [
    /return\{type:"response",parts:(?<turn>[$\w]+)\.parts\.map\((?<part>[$\w]+)=>(?<revive>[$\w]+)\(\k<part>\)\),participant:\k<turn>\.participant,details:\k<turn>\.details\}\}\)\)(?=,[$\w]+\.hasActiveResponseCallback)/g,
    'ChatSessions._doInitializeContent history usage',
  ],
  liveTurnStats: [
    /(?<modelVar>[$\w]+)\.setResponse\((?<req>[$\w]+),(?<res>[$\w]+)\),[$\w]+\(\),(?=this\.trace\("sendRequest",`Provider returned response for session \$\{\k<modelVar>\.sessionResource\}`\))/g,
    'ChatService.sendRequest live turn stats',
  ],
  liveUsageProgress: [
    /if\((?<item>[A-Za-z_$][\w$]*)\.kind==="usage"\)\{(?=(?<isSubagent>[A-Za-z_$][\w$]*)\?(?<parts>[A-Za-z_$][\w$]*)\.push\(\{kind:"usage",promptTokens:\k<item>\.promptTokens,completionTokens:\k<item>\.completionTokens,outputBuffer:\k<item>\.outputBuffer,copilotCredits:\k<item>\.copilotCredits,promptTokenDetails:\k<item>\.promptTokenDetails\}\):(?<response>[A-Za-z_$][\w$]*)\?\k<response>\.setUsage\(\{kind:"usage",promptTokens:\k<item>\.promptTokens,completionTokens:\k<item>\.completionTokens,outputBuffer:\k<item>\.outputBuffer,copilotCredits:\k<item>\.copilotCredits,promptTokenDetails:\k<item>\.promptTokenDetails\}\):this\._logService\.warn\()/g,
    'MainThreadChatAgents2.$handleProgressChunk live usage stats',
  ],
  externalEditBaseline: [
    /if\((?<item>[A-Za-z_$][\w$]*)\.kind==="externalEdits"\)\{(?=if\((?<session>[A-Za-z_$][\w$]*)\?\.editingSession&&(?<idx>[A-Za-z_$][\w$]*)!==void 0&&(?<reqId>[A-Za-z_$][\w$]*)\)\{let [A-Za-z_$][\w$]*=\k<item>\.start\?await \k<session>\.editingSession\.startExternalEdits\(\k<reqId>,\k<idx>,(?<revive>[A-Za-z_$][\w$]*)\(\k<item>\.resources\),\k<item>\.undoStopId\):await \k<session>\.editingSession\.stopExternalEdits\(\k<reqId>,\k<idx>\);(?<parts>[A-Za-z_$][\w$]*)\.push\()/g,
    'MainThreadChatAgents2.$handleProgressChunk externalEdits baseline',
  ],
  liveEditPill: [
    /if\((?<item>[A-Za-z_$][\w$]*)\.kind==="externalEdits"\)\{if\((?<session>[A-Za-z_$][\w$]*)\?\.editingSession&&(?<idx>[A-Za-z_$][\w$]*)!==void 0&&(?<reqId>[A-Za-z_$][\w$]*)\)\{let [A-Za-z_$][\w$]*=\k<item>\.start\?await \k<session>\.editingSession\.startExternalEdits\(\k<reqId>,\k<idx>,(?<revive>[A-Za-z_$][\w$]*)\(\k<item>\.resources\),\k<item>\.undoStopId\):await \k<session>\.editingSession\.stopExternalEdits\(\k<reqId>,\k<idx>\);(?<parts>[A-Za-z_$][\w$]*)\.push\(\.\.\.[A-Za-z_$][\w$]*\)\}continue\}(?=if\(\k<item>\.kind==="beginToolInvocation"\)\{)/g,
    'MainThreadChatAgents2.$handleProgressChunk live edit pill',
  ],
  workingSetDedup: [
    /\brenderChatEditingSessionWithEntries\((?<arg0>[A-Za-z_$][\w$]*),(?<arg1>[A-Za-z_$][\w$]*),(?<arg2>[A-Za-z_$][\w$]*),(?<arg3>[A-Za-z_$][\w$]*)\)\{/g,
    'renderChatEditingSessionWithEntries deduplication',
  ],
  editingActionNotify: [
    /\bnotifyUserAction\((?<action>[A-Za-z_$][\w$]*)\)\{if\(this\._chatServiceTelemetry\.notifyUserAction\(\k<action>\),this\._onDidPerformUserAction\.fire\(\k<action>\),\k<action>\.action\.kind==="chatEditingSessionAction"\)\{let (?<model>[A-Za-z_$][\w$]*)=this\._sessionModels\.get\(\k<action>\.sessionResource\);\k<model>&&\k<model>\.notifyEditingAction\(\k<action>\.action\)(?=\}\})/g,
    'ChatService.notifyUserAction editing action sync',
  ],
  sideChatSession: [
    /(?<dto>[A-Za-z_$][\w$]*)\.hasForkHandler&&!this\.forkSession&&\(this\.forkSession=async\((?<c>[A-Za-z_$][\w$]*),(?<l>[A-Za-z_$][\w$]*)\)=>\{let (?<u>[A-Za-z_$][\w$]*)=await this\._proxy\.\$forkChatSession\(this\._providerHandle,this\.sessionResource,\k<c>\?this\.toRequestDto\(\k<c>\):void 0,\k<l>\);return (?<revive>[A-Za-z_$][\w$]*)\(\k<u>\)\}\)/g,
    'RemoteSession sideChat and fork bridge',
  ],
  subagentReadOnly: [
    /this\._canUseTools=t\.canUseTools,this\.isReadOnly=t\.isReadOnly\?\?(?<constObs>[$\w]+)\(!1\)/g,
    'ChatModel subagent read-only enforcement',
  ],
  subagentSessionInput: [
    /sessionResource:(?<sess>[$\w]+),canUseTools:!1,transferEditingSession:[$\w]+\.transferredState\?\.editingSession,inputState:[$\w]+,isReadOnly:[$\w]+\.isReadOnly/g,
    'ChatService.createRemoteSessionModel subagent input isolation',
  ],
  editorEditingSession: [
    /(?<loc>[$\w]+)==="panel"&&(?<model>[$\w]+)\.startEditingSession\(!0,(?<transfer>[$\w]+)\)/g,
    'ChatService._startSession antigravity editor editingSession',
  ],
  modePermissionsPicker: [
    /\brenderLabel\((?<el>[$\w]+)\)\{let (?<children>[$\w]+)=\[\];\k<el>\.classList\.add\("chat-session-option-picker"\);let (?<group>[$\w]+)=this\.delegate\.getOptionGroup\(\),(?<compact>[$\w]+)=this\._pickerOptions\?\.compact\.get\(\)\?\?!1;\k<el>\.classList\.toggle\("compact",\k<compact>\);(?=let (?<label>[$\w]+)=this\.currentOption\?\.name\?\?\k<group>\?\.description\?\?[$\w]+\(\d+,null\),(?<isDefaultIcon>[$\w]+)=this\.currentOption\?\.default&&this\.currentOption\?\.icon;return \k<el>\.classList\.toggle\("icon-only",\k<compact>&&!!this\.currentOption\?\.icon\),this\.currentOption\?\.icon&&\k<children>\.push\((?<renderIcon>[A-Za-z_$][\w$]*)\((?<toIcon>[A-Za-z_$][\w$]*)\(this\.currentOption\.icon\)\)\),!\k<isDefaultIcon>&&\(!\k<compact>\|\|!this\.currentOption\?\.icon\)&&\k<children>\.push\((?<dom>[A-Za-z_$][\w$]*)\("span\.chat-session-option-label",void 0,\k<label>\)\),(?<reset>[A-Za-z_$][\w$]*)\(\k<el>,\.\.\.\k<children>\),this\.setAriaLabelAttributes\(\k<el>\),\k<el>\.ariaLabel=\k<label>,null\})/g,
    'ChatSessionOptionPicker.renderLabel 2-tier mode and permissions picker',
  ],
};

const SESSIONS_ANCHORS = {
  ...COMMON_ANCHORS,
  panel: [
    'if(this.chatEntitlementService.sentiment.hidden||e.add(this.instantiationService.createInstance(',
    'Sessions.createCombinedPanelContent insertion point',
  ],
  panelMethod: [/\bcreateCombinedPanelContent\([$\w]+(?:,[$\w]+)*\)\{/g, 'Sessions.createCombinedPanelContent method'],
  panelDom: [
    /[,;](?<append>[A-Za-z_$][\w$]*)=[A-Za-z_$][\w$]*\((?<parent>[$\w]+),(?<element>[A-Za-z_$][\w$]*)\("\.sessions-account-titlebar-panel-identities"\)\);/g,
    'Sessions account panel DOM helpers',
  ],
  panelActions: [
    /=e\.add\(new (?<actionBar>[A-Za-z_$][\w$]*)\([$\w]+\)\);[\s\S]{0,160}?e\.add\((?<bar>[$\w]+)\.onWillRun\(\(\)=>\{this\.hoverService\.hideHover\(!0\),this\.clickPanelDisposable\.clear\(\)\}\)\),\k<bar>\.push\(e\.add\(new (?<action>[A-Za-z_$][\w$]*)\("copilot\.manageModels",/g,
    'Sessions account panel action helpers',
  ],
  chatStatus: [
    /(?:\bvar |,)(?<chatStatusToken>[A-Za-z_$][\w$]*)=[$\w]+\("chatStatusItemService"\)/g,
    'Sessions chat status item service',
  ],
  contributed: ['renderContributedSections(e){for(let t of e){', 'Sessions.renderContributedSections'],
  sessionsModelHelpers: [
    /function (?<getModels>[$\w]+)\((?<lms>[$\w]+)\)\{return \k<lms>\.getLanguageModelIds\(\)\.map\([$\w]+=>\{let [$\w]+=\k<lms>\.lookupLanguageModel\([$\w]+\);return [$\w]+\?\{identifier:[$\w]+,metadata:[$\w]+\}:void 0\}\)\.filter\([$\w]+=>[$\w]+!==void 0\)\}function [$\w]+\([\s\S]{1,400}?function (?<resolveModel>[$\w]+)\([$\w]+,[$\w]+,[$\w]+,[$\w]+\)\{return [$\w]+\([$\w]+,[$\w]+,\{hasLiveModels:/g,
    'Sessions language model snapshot helpers',
  ],
  sessionsOptionPicker: [
    /\bvar (?<mutCls>[$\w]+)=class extends [$\w]+\{constructor\([$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+,[$\w]+\)\{let\{group:[$\w]+,item:[$\w]+\}=[$\w]+,[\s\S]{1,350}?getActions:\(\)=>this\.getDropdownActions\(\)/g,
    'Sessions ChatSessionOptionPicker class',
  ],
  sessionsChatInputPicker: [
    /id:(?<chatInput>[$\w]+)\.ChatInput,order:4,group:"navigation",when:(?<expr>[$\w]+)\.and\((?<ctx>[$\w]+)\.chatSessionHasModels,\k<ctx>\.chatSessionType\.isEqualTo\((?<providerEnum>[$\w]+)\.Cloud\),\k<ctx>\.lockedToCodingAgent\)\},(?=\{id:\k<chatInput>\.ChatInputSecondary,order:4,group:"navigation",when:\k<expr>\.and\(\k<ctx>\.chatSessionHasModels,\k<ctx>\.chatSessionType\.notEqualsTo\(\k<providerEnum>\.Cloud\),\k<expr>\.or\((?<isSess>[$\w]+)\.negate\(\),)/g,
    'Sessions opened chat primary option picker menu',
  ],
  sessionsNewModeViewItem: [
    /(?<expr>[$\w]+)\.and\((?<sessionsWin>[$\w]+(?:\.negate\(\))?),(?<ctx>[$\w]+)\.enabled,[$\w]+\.or\([$\w]+,(?<tiKey>[$\w]+)\.isEqualTo\((?<sandboxProv>[$\w]+)\)\)\),[$\w]+=class extends [$\w]+\{static\{this\.ID="workbench\.contrib\.copilotPickerActionViewItems"\}constructor\((?<reg>[$\w]+),(?<layout>[$\w]+)\)\{super\(\),this\._register\(\k<reg>\.register\((?<menuId>[$\w]+\.NewSessionControl),"sessions\.sandbox\.modePicker",\([$\w]+,[$\w]+,[$\w]+\)=>\{let [$\w]+=[$\w]+\.invokeFunction\([$\w]+=>[$\w]+\.get\((?<mgmtSvc>[$\w]+)\)\);return new [$\w]+\([\s\S]{1,120}?\)\}\)\)/g,
    'Sessions NewSessionControl mode picker view item registry',
  ],
  sessionsNewModeAction: [
    /function [$\w]+\(\)\{let (?<disp>[$\w]+)=new [$\w]+;for\(let\[[$\w]+,[$\w]+,[$\w]+\]of\[\["sessions\.sandbox\.modePicker"[\s\S]{1,220}?\k<disp>\.add\((?<regAct>[$\w]+)\(class extends (?<actCls>[$\w]+)\{[\s\S]{1,180}?\}\)\);(?=return \k<disp>\})/g,
    'Sessions NewSessionControl mode picker menu action registration',
  ],
  sessionsDraftFactory: [
    /_createDraftSession\([$\w]+,[$\w]+,[$\w]+\)\{if\(this\._assertCloudSessionsEnabled\(\)[\s\S]{1,1200}?[,;](?<uriVar>[$\w]+)=(?<uriCls>[$\w]+)\.from\(\{scheme:[$\w]+,path:`\/untitled-\$\{(?<uuidFn>[$\w]+)\(\)\}`\}\),(?<varName>[$\w]+)=this\.(?<inst>[$\w]+)\.createInstance\((?<draftCls>[$\w]+),/g,
    'Sessions draft session class and URI factory',
  ],
  sessionsCacheItem: [
    /_refreshSessionCache\(\)\{if\(this\.providerMode==="sandbox"\)return;[\s\S]{1,600}?let (?<item>[$\w]+)=new (?<itemCls>[$\w]+)\((?<agent>[$\w]+),this\.id,this\.gitHubService,this\.pullRequestIconCache,this\.logService\);/g,
    'Sessions cached session item wrapper',
  ],
  sessionsDefaultProvider: [
    [
      // VS Code 1.149 inserts provider setup calls before registerProvider. Match the stable shape, not statement order.
      /function [$\w]+\((?<services>[$\w]+)\)\{let (?<inst>[$\w]+)=\k<services>\.get\([$\w]+\),(?<regSvc>[$\w]+)=\k<services>\.get\([$\w]+\)[\s\S]{0,240}?,(?<disp>[$\w]+)=new [$\w]+,(?<prov>[$\w]+)=\k<disp>\.add\(\k<inst>\.createInstance\((?<xfeCls>[$\w]+),"default"\)\);(?=if\([\s\S]{0,200}?\k<disp>\.add\(\k<regSvc>\.registerProvider\(\k<prov>\)\),)/g,
    ],
    'Sessions default provider registration',
  ],
  sessionsSubagentOpener: [
    /static\{this\.ID="workbench\.contrib\.openSubagentChatActionViewItem"\}constructor\((?<reg>[$\w]+),(?<mgmt>[$\w]+),(?<hosts>[$\w]+),[$\w]+,[$\w]+\)\{[\s\S]{1,350}?open:async (?<arg>[$\w]+)=>\{(?=let [$\w]+=\k<arg>\.chatResource,)/g,
    'Sessions subagent openChatToSide antigravity bridge',
  ],
  sessionsSubagentTrack: [
    /static\{this\.ID="workbench\.contrib\.openSubagentChatActionViewItem"\}[\s\S]{1,1200}?let (?<item>[$\w]+)=[$\w]+\.createInstance\([$\w]+,void 0,[$\w]+,\{\.\.\.[$\w]+,draggable:!0\},!1\);(?=return \k<item>\.trackEnabled\()/g,
    'Sessions subagent pill enablement and drag bridge',
  ],
};

const WORKBENCH_ANCHORS = {
  ...COMMON_ANCHORS,
  accounts: [
    /if\(h\.length\)\{r\.length&&r\.push\(new (?<separator>[A-Za-z_$][\w$]*)\);for\(let g of h\)r\.push\(g instanceof [$\w]+\?t\.add\(g\):g\)\}(?=return p\(u\),r\})/g,
    'Workbench.resolveMainMenuActions',
  ],
};

function matchAnchor(content, pattern) {
  if (typeof pattern === 'string') {
    const index = content.indexOf(pattern);
    if (index === -1) {
      return { match: null, duplicate: false };
    }
    return {
      match: { start: index, end: index + pattern.length },
      duplicate: content.indexOf(pattern, index + 1) !== -1,
    };
  }
  const all = [...content.matchAll(pattern)];
  const first = all[0];
  if (first === undefined) {
    return { match: null, duplicate: false };
  }
  return {
    match: { start: first.index, end: first.index + first[0].length, groups: first.groups },
    duplicate: all.length > 1,
  };
}

// Hooks are resolved independently: a release that moves one injection point only disables that hook.
function resolveAnchors(content, anchors) {
  const matches = {};
  const missing = [];
  const errors = [];
  for (const [name, [patterns, label, options = {}]] of Object.entries(anchors)) {
    let duplicate = false;
    let selected;
    for (const pattern of Array.isArray(patterns) ? patterns : [patterns]) {
      const result = matchAnchor(content, pattern);
      if (result.match === null) {
        continue;
      }
      if (result.duplicate) {
        duplicate = true;
        continue;
      }
      selected = result.match;
      break;
    }
    if (selected !== undefined) {
      matches[name] = selected;
    } else {
      missing.push({ name, label, duplicate });
      if (options.required) {
        errors.push(duplicate ? `Anchor matched more than once: ${label}` : `Anchor not found: ${label}`);
      }
    }
  }
  return { complete: missing.length === 0, matches, missing, errors };
}

module.exports = { SESSIONS_ANCHORS, WORKBENCH_ANCHORS, resolveAnchors };
