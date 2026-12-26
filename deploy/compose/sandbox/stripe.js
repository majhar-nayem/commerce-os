// The calls of Stripe.js that the storefront makes, against the sandbox this file came from.
(() => {
  const origin = new URL(document.currentScript.src).origin;
  window.Stripe = () => ({
    elements({ clientSecret }) {
      let frame;
      const listeners = {};
      const emit = (type, event) => (listeners[type] ?? []).forEach((fn) => fn(event));
      const element = {
        on: (type, fn) => ((listeners[type] ??= []).push(fn), element),
        mount(target) {
          frame = document.createElement("iframe");
          frame.src = `${origin}/frame`;
          frame.title = "Secure payment form";
          frame.style.cssText = "border:0;width:100%;height:230px;display:block;color-scheme:light";
          frame.addEventListener("load", () => emit("ready", { elementType: "payment" }));
          (typeof target === "string" ? document.querySelector(target) : target).append(frame);
        },
        unmount: () => frame?.remove(),
        destroy: () => frame?.remove(),
      };
      return { create: () => element, getElement: () => element, submit: async () => ({}), _: { clientSecret, frame: () => frame } };
    },
    confirmPayment({ elements, confirmParams }) {
      const { clientSecret, frame } = elements._;
      return new Promise((resolve) => {
        const answer = (e) => {
          if (e.origin !== origin || e.source !== frame().contentWindow) return;
          removeEventListener("message", answer);
          if (e.data.redirect) location.assign(new URL(e.data.redirect, origin));
          else resolve({ error: e.data.error });
        };
        addEventListener("message", answer);
        frame().contentWindow.postMessage({ client_secret: clientSecret, return_url: confirmParams.return_url }, origin);
      });
    },
  });
})();
