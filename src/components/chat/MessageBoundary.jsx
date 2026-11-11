"use client";

import { Component } from "react";

// ERROR BOUNDARY for ONE message bubble.
//
// A single malformed/legacy record (or any render-time throw inside a bubble) must never
// blank the whole conversation: the failure is contained to that one bubble, which renders a
// neutral placeholder instead, and the rest of the chat (including live updates) keeps
// working. Only a SANITIZED error name is logged - never message content, ids or a stack.
class MessageBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error("Message bubble render failed:", error?.name || "Error");
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="flex justify-center">
          <p className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs italic text-slate-500">
            This message could not be displayed.
          </p>
        </div>
      );
    }
    return this.props.children;
  }
}

export default MessageBoundary;
