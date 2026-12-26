"use server";
// What a customer can do with their account. The shop decides whose it is from the session; each
// action here is reachable by anybody with any arguments, so each checks what it was given.
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { Told } from "@/app/actions";
import { farewell, keepSession, welcome } from "@/lib/account";
import { api, ApiError } from "@/lib/api";
import { config } from "@/lib/config";
import { AddressForm, check, Form, newPassword, ProfileForm, typed, type Typed } from "@/lib/form";
import { local } from "@/lib/next";
import { UNREACHABLE, whyAccount } from "@/lib/words";

const ID = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const text = (f: FormData, name: string): string => {
  const v = f.get(name);
  return typeof v === "string" ? v.slice(0, 400) : "";
};

/** The shopper's words for a refusal; anything that is not one is a fault, and stays one. */
function said(err: unknown): string {
  if (!(err instanceof ApiError)) throw err;
  console.warn("shop api:", err.message);
  return whyAccount(err.code) ?? (err.passing ? UNREACHABLE : "That did not work. Look it over and try again.");
}

const Email = z.object({ email: Form.shape.email });

export async function signIn(_: Typed<"email" | "password"> | null, f: FormData): Promise<Typed<"email" | "password">> {
  const { email } = typed(Email, f);
  const values = { email, password: "" }; // what was typed there is not sent back
  const c = check(Email, { email });
  const password = text(f, "password");
  const errors = { ...("errors" in c ? c.errors : {}), ...(password === "" ? { password: "Enter your password." } : {}) };
  if ("errors" in c || password === "") return { values, errors };
  try {
    await welcome(await api.signIn(c.ok.email, password));
  } catch (err) {
    return { values, errors: {}, problem: said(err) };
  }
  redirect(local(f.get("next")));
}

export interface Asked extends Typed<"email"> {
  sent?: true;
}

/** Asks for the letter that opens an account, or gives it a new password: it is the same letter. */
export async function askLink(_: Asked | null, f: FormData): Promise<Asked> {
  const values = typed(Email, f);
  const c = check(Email, values);
  if ("errors" in c) return { values, errors: c.errors };
  try {
    await api.askLink(c.ok.email);
    return { values: c.ok, errors: {}, sent: true };
  } catch (err) {
    return { values, errors: {}, problem: said(err) };
  }
}

export async function useLink(_: Typed<"name" | "password"> | null, f: FormData): Promise<Typed<"name" | "password">> {
  const values = { name: text(f, "name"), password: "" };
  const errors: Partial<Record<"name" | "password", string>> = {};
  const name = f.has("name") ? ProfileForm.shape.name.safeParse(values.name) : undefined;
  if (name?.success === false) errors.name = name.error.issues[0]?.message ?? "";
  const password = newPassword.safeParse(f.get("password"));
  if (!password.success) errors.password = password.error.issues[0]?.message ?? "";
  if (name?.success === false || !password.success) return { values, errors };
  try {
    await welcome(await api.useLink({ link: text(f, "link"), password: password.data, ...(name === undefined ? {} : { name: name.data }) }));
  } catch (err) {
    return { values, errors: {}, problem: said(err) };
  }
  redirect("/account");
}

export async function signOut(): Promise<void> {
  await farewell();
  redirect("/");
}

export async function saveProfile(_: (Typed<"name" | "phone"> & { saved?: true }) | null, f: FormData): Promise<Typed<"name" | "phone"> & { saved?: true }> {
  const values = typed(ProfileForm, f);
  const c = check(ProfileForm, values);
  if ("errors" in c) return { values, errors: c.errors };
  try {
    await api.saveProfile(c.ok);
    refresh();
    return { values: c.ok, errors: {}, saved: true };
  } catch (err) {
    return { values, errors: {}, problem: said(err) };
  }
}

export async function changePassword(_: Told | null, f: FormData): Promise<Told> {
  const password = newPassword.safeParse(f.get("password"));
  if (!password.success) return { ok: false, message: password.error.issues[0]?.message ?? "" };
  if (text(f, "current") === "") return { ok: false, message: "Enter your current password." };
  try {
    await keepSession(await api.changePassword(text(f, "current"), password.data));
    return { ok: true, message: "Your password is changed. Everywhere else, you are signed out." };
  } catch (err) {
    return { ok: false, message: err instanceof ApiError && err.code === "wrong_credentials" ? "That is not your current password." : said(err) };
  }
}

export interface Addressed extends Typed<keyof z.infer<typeof AddressForm>> {
  isDefault: boolean;
}

export async function saveAddress(_: Addressed | null, f: FormData): Promise<Addressed> {
  const values = typed(AddressForm, f);
  const isDefault = f.get("is_default") === "yes";
  const c = check(AddressForm, values);
  if ("errors" in c) return { values, isDefault, errors: c.errors };
  if (!config().countries.includes(c.ok.country)) return { values, isDefault, errors: { country: "Choose a country from the list." } };
  const id = f.has("id") ? ID.safeParse(f.get("id")) : undefined;
  if (id?.success === false) return { values, isDefault, errors: {}, problem: "That address is not in your account." };
  try {
    await api.saveAddress(id?.data, { ...c.ok, is_default: isDefault });
  } catch (err) {
    return { values, isDefault, errors: {}, problem: said(err) };
  }
  redirect("/account/addresses");
}

export async function removeAddress(_: Told | null, f: FormData): Promise<Told> {
  const id = ID.safeParse(f.get("id"));
  if (!id.success) return { ok: false, message: "That address is not in your account." };
  try {
    await api.removeAddress(id.data);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 404)) return { ok: false, message: said(err) }; // gone is what was asked for
  }
  redirect("/account/addresses");
}

export async function cancelOrder(_: Told | null, f: FormData): Promise<Told> {
  const id = ID.safeParse(f.get("id"));
  if (!id.success) return { ok: false, message: "That order is not in your account." };
  try {
    await api.cancelOrder(id.data);
    refresh();
    return { ok: true, message: "We are cancelling it. What you paid goes back the way it came." };
  } catch (err) {
    if (err instanceof ApiError && !err.passing) refresh(); // it is not as the page shows it
    return { ok: false, message: said(err) };
  }
}
