// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";
import * as defaultServer from "./default-server";
import * as storage from "./storage/storage";

const https = require("https");
const fs = require("fs");

defaultServer.start(function (err: Error, app: express.Express, storageApi: storage.Storage) {
  if (err) {
    throw err;
  }
  app.set("trust proxy", process.env.TRUST_PROXY || false);
  const httpsEnabled: boolean = Boolean(process.env.HTTPS) || false;
  const defaultPort: number = httpsEnabled ? 8443 : 3000;

  const port: number = Number(process.env.API_PORT) || Number(process.env.PORT) || defaultPort;
  const host = process.env.API_HOST;
  const reportListening = (scheme: string) => () => {
    console.log(`API listening on ${host || "all interfaces"}:${port} (${scheme})`);
  };
  let server: any;

  if (httpsEnabled) {
    const options = {
      key: fs.readFileSync("./certs/cert.key", "utf8"),
      cert: fs.readFileSync("./certs/cert.crt", "utf8"),
    };

    server = https.createServer(options, app).listen(port, host, reportListening("HTTPS"));
  } else {
    server = app.listen(port, host, reportListening("HTTP"));
  }

  server.setTimeout(0);

  let shuttingDown: boolean = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close((closeError?: Error) => {
      storageApi.dropAll()
        .then(() => process.exit(closeError ? 1 : 0))
        .catch(() => process.exit(1));
    });
    setTimeout(() => process.exit(1), 30000).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
});
