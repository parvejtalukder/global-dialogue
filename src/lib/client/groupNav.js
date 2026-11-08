// Pure mobile navigation state for the chat shell (group list ⇄ conversation).
// Kept framework-free so the "list → conversation → Back" behaviour is testable
// without a DOM. The sidebar is hidden on mobile when EITHER a DM is open OR a
// group is open — never depend on the DM-only `mobileChatOpen` alone.
export const isListHidden = ({ mobileChatOpen = false, groupSelected = false } = {}) =>
  Boolean(mobileChatOpen) || Boolean(groupSelected);

// Which mobile pane should be visible: the list, a group conversation, or a DM.
export const mobileView = ({ groupSelected = false, mobileChatOpen = false } = {}) => {
  if (groupSelected) return "group";
  if (mobileChatOpen) return "chat";
  return "list";
};

// Back from a group conversation always returns to the list.
export const afterGroupBack = () => ({ groupSelected: false, mobileChatOpen: false, view: "list" });
