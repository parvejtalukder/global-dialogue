// Mobile group navigation state (pure; NO DOM). Group list -> conversation -> Back.
import { afterGroupBack, isListHidden, mobileView } from "../../src/lib/client/groupNav.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// The list is a full-width pane unless a conversation (group OR DM) is open.
ok("list is visible on mobile by default", isListHidden({}) === false);
ok("opening a GROUP hides the list (full-width conversation)", isListHidden({ groupSelected: true }) === true);
ok("opening a DM hides the list", isListHidden({ mobileChatOpen: true }) === true);

// mobileView picks exactly one pane.
ok("mobileView: list", mobileView({}) === "list");
ok("mobileView: group conversation", mobileView({ groupSelected: true }) === "group");
ok("mobileView: direct chat", mobileView({ mobileChatOpen: true }) === "chat");
ok("a selected group wins over a DM flag", mobileView({ groupSelected: true, mobileChatOpen: true }) === "group");

// Back from a group restores the list (and clears the DM flag too).
{
  const back = afterGroupBack();
  ok(
    "Back from a group restores the list",
    back.groupSelected === false && back.mobileChatOpen === false && back.view === "list" && isListHidden(back) === false
  );
}

console.log(out.join("\n"));
console.log(`SUMMARY groups.nav: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
