//! Panel 前端扩展 SDK。
//!
//! 这是模块包唯一允许依赖的壳入口。新增导出必须保持向后兼容；业务模块
//! 不得 import `../src/**`，以免把私有实现变成偶然 API。

export { state, dispatch } from './store';
export { activeTeam } from './state';
// 扩展控制布局和操作；通用表单仅解释模块声明的描述符。
export { default as InstanceUiRenderer } from './components/instance-ui/InstanceUiRenderer.vue';
export { initialState, reduce, type AppState } from './state';
export { sendCommand, sendPending } from './connection';
export { parseEvent, serializeCommand } from './protocol';
export { isPending, releasePending, trackRequest, usePending } from './pending';
export { confirmDialog } from './confirm';
export { scopedKey, sessionKey, teamKey } from './keys';
export {
  currentTeam,
  moduleMounted,
  teamModuleEnabled,
  teamToolAvailable,
} from './capabilities';
export { entryOverlay, setEntryOverlay, toggleEntryOverlay } from './overlays';
export { federatedPeerLabel, remoteDirectoryLabel } from './federation-names';
export {
  setMainView,
  hasMainViewSwitcher,
  type MainViewId,
} from './main-views';
export {
  definePanelExtension,
  registerPanelExtension,
  overlayId,
  mainViewId,
  panelMainViews,
  findMainView,
  panelEntryActions,
  panelInlineTool,
  panelLinkAction,
  notifyPanelExtensionsResync,
  panelSessionBusy,
  panelToolIcon,
  panelToolPresentation,
  type PanelAppContext,
  type PanelEntryAction,
  type PanelExtension,
  type PanelExtensionHooks,
  type PanelInlineTool,
  type PanelInlineToolRenderer,
  type PanelMainView,
  type PanelOverlay,
  type PanelRailCard,
  type PanelSlotContext,
} from './extensions/registry';
export type * from './protocol';
