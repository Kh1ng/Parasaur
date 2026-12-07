import { useUiStore } from './uiStore.js';

describe('chat command queue', () => {
  it('carries the profile it was issued for and exactly one claim wins', () => {
    const store = useUiStore.getState();
    store.issueChatCommand('nextChat', 'proj-a');
    expect(useUiStore.getState().chatCommand).toEqual({ kind: 'nextChat', claimed: false, profile: 'proj-a' });
    expect(useUiStore.getState().claimChatCommand()).toBe(true);
    expect(useUiStore.getState().claimChatCommand()).toBe(false);
    expect(useUiStore.getState().chatCommand?.claimed).toBe(true);
    useUiStore.getState().clearChatCommand();
    expect(useUiStore.getState().chatCommand).toBeNull();
  });

  it('issues a fresh unclaimed command each time', () => {
    useUiStore.getState().issueChatCommand('stopTurn', 'proj-b');
    expect(useUiStore.getState().chatCommand).toEqual({ kind: 'stopTurn', claimed: false, profile: 'proj-b' });
    useUiStore.getState().clearChatCommand();
  });
});

describe('shortcut remap updates', () => {
  it('applies a batch of updates in one persist', () => {
    useUiStore.getState().setShortcutBindings({ 'chat.new': 'mod+k', 'palette.open': null });
    expect(useUiStore.getState().shortcutRemaps['chat.new']).toBe('mod+k');
    expect(useUiStore.getState().shortcutRemaps['palette.open']).toBeNull();
    useUiStore.getState().resetShortcuts();
    expect(useUiStore.getState().shortcutRemaps).toEqual({});
  });
});
