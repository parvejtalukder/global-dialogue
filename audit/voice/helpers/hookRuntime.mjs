// Minimal React hook runtime: executes a hook function with real state/refs/callbacks and
// runs its effects, WITHOUT a DOM. This lets tests execute the ACTUAL hook source (the
// difference that catches "ReferenceError: X is not defined" at runtime).
import React from "react";

const holder = () =>
  React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ||
  React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED ||
  null;

export const createHookRuntime = () => {
  const refs = [];
  const states = [];
  let effects = [];
  // Effect dependencies per hook slot: exactly like React, an effect re-runs only when its
  // dependencies changed. Without this a bare re-render would re-run the hook's mount
  // effect (which resets the session) and post-event state could never be observed.
  const effectDeps = [];
  let cursor = 0;
  let changes = 0; // every setter bumps this, so a settled render can be detected

  const depsChanged = (index, deps) => {
    const previous = effectDeps[index];
    if (!previous || !deps) return true;
    if (previous.length !== deps.length) return true;
    return deps.some((value, i) => !Object.is(value, previous[i]));
  };

  const dispatcher = {
    useState(initial) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      const set = (value) => {
        const next = typeof value === "function" ? value(states[i]) : value;
        if (next !== states[i]) {
          states[i] = next;
          changes += 1;
        }
      };
      return [states[i], set];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useCallback(fn) {
      const i = cursor++;
      refs[i] = fn;
      return fn;
    },
    useMemo(fn) {
      cursor++;
      return fn();
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (depsChanged(i, deps)) effects.push(fn);
      effectDeps[i] = deps;
    },
    useLayoutEffect(fn, deps) {
      const i = cursor++;
      if (depsChanged(i, deps)) effects.push(fn);
      effectDeps[i] = deps;
    },
    useInsertionEffect() {
      cursor++;
    },
    useImperativeHandle() {
      cursor++;
    },
    useContext() {
      cursor++;
      return null;
    },
    useReducer(reducer, initial, init) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof init === "function" ? init(initial) : initial;
      return [states[i], (action) => (states[i] = reducer(states[i], action))];
    },
    useDebugValue() {
      cursor++;
    },
    useId() {
      cursor++;
      return "test-id";
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      cursor++;
      return getSnapshot();
    },
    useTransition() {
      cursor++;
      return [false, (fn) => fn()];
    },
    useDeferredValue(value) {
      cursor++;
      return value;
    },
    useOptimistic(value) {
      cursor++;
      return [value, () => {}];
    },
    useActionState() {
      cursor++;
      return [null, () => {}, false];
    },
  };

  return {
    states,
    // Re-execute the hook with the current state (what React does after an event updates
    // state), so post-event values are observable.
    render(hookFn, props) {
      return this.mount(hookFn, props);
    },
    // Call the hook exactly once (as React does on mount) and run its effects.
    mount(hookFn, props) {
      const internals = holder();
      if (!internals) {
        throw new Error("React internals are unavailable; cannot execute the hook.");
      }
      // React 19 exposes the current dispatcher as a MINIFIED property (`H`); older
      // versions expose `ReactCurrentDispatcher.current`.
      const previousHolder = internals.ReactCurrentDispatcher || null;
      const hasMinified = typeof internals.H !== "undefined" || "H" in internals;
      const previous = hasMinified ? internals.H : previousHolder && previousHolder.current;
      if (hasMinified) internals.H = dispatcher;
      else if (previousHolder) previousHolder.current = dispatcher;
      else throw new Error("React internals are unavailable; cannot execute the hook.");
      cursor = 0;
      let api = null;
      const cleanups = [];
      try {
        // Render + run effects until the state settles (React re-renders after an effect
        // updates state, which is how `supported`/`localeReady` become observable).
        for (let pass = 0; pass < 6; pass += 1) {
          const before = changes;
          cursor = 0;
          api = hookFn(props);
          const pending = effects;
          effects = [];
          if (!pending.length) break;
          for (const effect of pending) {
            const cleanup = effect();
            if (typeof cleanup === "function") cleanups.push(cleanup);
          }
          if (changes === before) break;
        }
      } finally {
        if (hasMinified) internals.H = previous;
        else if (previousHolder) previousHolder.current = previous;
      }
      return { api, cleanups, states, refs };
    },
  };
};

// Browser-ish globals the hook touches (no DOM implementation needed).
export const installBrowserStubs = () => {
  const listeners = new Map();
  const documentStub = {
    visibilityState: "visible",
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const windowStub = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: (type) => listeners.delete(type),
  };
  const define = (name, value) => {
    try {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    } catch {
      // A read-only global (e.g. navigator on newer Node) is left untouched: the hook does
      // not require it.
    }
  };
  define("document", documentStub);
  define("window", windowStub);
  if (!globalThis.navigator) define("navigator", { userAgent: "test" });
  return { documentStub, windowStub, listeners };
};
