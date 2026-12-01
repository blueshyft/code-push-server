// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";
import multer = require("multer");

const UPLOAD_SIZE_LIMIT_MB = parseInt(process.env.UPLOAD_SIZE_LIMIT_MB, 10) || 200;
const uploadPackage = multer({
  dest: require("os").tmpdir(),
  limits: {
    fileSize: UPLOAD_SIZE_LIMIT_MB * 1048576,
    files: 1,
    fields: 1,
    fieldSize: 64 * 1024,
    fieldNameSize: 64,
    parts: 3,
  },
}).single("package");

export const fileUploadMiddleware: express.RequestHandler = (req, res, next) => {
  uploadPackage(req, res, (err: any): void => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        res.status(413).send(`The uploaded file is larger than the size limit of ${UPLOAD_SIZE_LIMIT_MB} megabytes.`);
      } else {
        res.status(400).send("Invalid release upload.");
      }
      return;
    }

    next(err);
  });
};
