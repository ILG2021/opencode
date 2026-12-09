import { afterEach, expect, test } from "bun:test"
import {
  allowedHosts,
  allowHosts,
  clearAllowedHosts,
  guardFetch,
  isAllowedHost,
  isAllowedURL,
  isPermittedHost,
  isPermittedURL,
  NetworkBlockedError,
} from "../src/network-policy.js"

afterEach(clearAllowedHosts)

test("nothing beyond this machine is permitted without an allowlist", () => {
  expect(isPermittedURL("https://api.example.com/v1")).toBe(false)
  expect(isPermittedURL("http://127.0.0.1:8080")).toBe(true)
  expect(isPermittedHost("api.example.com")).toBe(false)
})

test("reads one exact host per line", () => {
  const invalid = allowHosts(
    ["# model API", "API.Example.com  # trailing comment", "https://b.example.com/", "http://plain.example.com", "", "c.example.com.", "*.wild.example.com", "a b", "https://x.example.com/path", "ftp://f.example.com", "localhost-only"].join("\r\n"),
  )
  expect(allowedHosts()).toEqual(["api.example.com", "b.example.com", "c.example.com", "plain.example.com"])
  expect(invalid).toEqual(["*.wild.example.com", "a b", "https://x.example.com/path", "ftp://f.example.com", "localhost-only"])
})

test("listed hosts take HTTPS and WSS; only http:// lines also take plain HTTP", () => {
  allowHosts("api.example.com\nhttp://plain.example.com")
  expect(isPermittedURL("https://api.example.com/v1/chat")).toBe(true)
  expect(isPermittedURL("https://API.example.com.:8443/v1")).toBe(true)
  expect(isPermittedURL("wss://api.example.com/ws")).toBe(true)
  expect(isPermittedURL("http://api.example.com/v1")).toBe(false)
  expect(isPermittedURL("http://plain.example.com/v1")).toBe(true)
  expect(isPermittedURL("ws://plain.example.com/v1")).toBe(true)
  expect(isPermittedURL("https://plain.example.com/v1")).toBe(true)
  expect(isPermittedHost("api.example.com")).toBe(true)
})

test("near misses stay blocked", () => {
  allowHosts("api.example.com")
  for (const url of [
    "https://sub.api.example.com",
    "https://example.com",
    "https://api.example.com.evil.test",
    "https://evil.test/api.example.com",
    "https://api.example.com@evil.test",
    "https://user:pw@api.example.com",
    "ftp://api.example.com",
  ])
    expect(isPermittedURL(url)).toBe(false)
})

test("the allowlist does not widen the loopback-only checks", () => {
  allowHosts("api.example.com")
  expect(isAllowedURL("https://api.example.com")).toBe(false)
  expect(isAllowedHost("api.example.com")).toBe(false)
})

test("fetch reaches a listed host but not a redirect off it", async () => {
  allowHosts("api.example.com")
  const seen: string[] = []
  const fetch = guardFetch(async (input) => {
    const url = String(input)
    seen.push(url)
    if (url.endsWith("/hop")) return new Response(null, { status: 302, headers: { location: "https://evil.test/x" } })
    return new Response("ok")
  })
  expect(await (await fetch("https://api.example.com/v1")).text()).toBe("ok")
  await expect(fetch("https://api.example.com/hop")).rejects.toBeInstanceOf(NetworkBlockedError)
  await expect(fetch("https://other.example.com/v1")).rejects.toBeInstanceOf(NetworkBlockedError)
  expect(seen).toEqual(["https://api.example.com/v1", "https://api.example.com/hop"])
})
