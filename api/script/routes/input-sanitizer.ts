// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";

export function InputSanitizer(req: express.Request, res: express.Response, next: (err?: any) => void): any {
  if (req.query) {
    req.query.deploymentKey = trimInvalidCharacters(req.query.deploymentKey || req.query.deployment_key);
  }

  next();
}

function trimInvalidCharacters(text: unknown): string | undefined {
  return typeof text === "string" ? text.trim() : undefined;
}
