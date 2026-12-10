/// <reference types="astro/client" />

declare namespace App {
  interface Locals {
    user: import("./lib/auth").User | null;
  }
}

declare const __ASSET_V__: string;
