// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";
import * as semver from "semver";

import * as utils from "../utils/common";
import * as acquisitionUtils from "../utils/acquisition";
import * as errorUtils from "../utils/rest-error-handling";
import * as redis from "../redis-manager";
import * as restHeaders from "../utils/rest-headers";
import * as rolloutSelector from "../utils/rollout-selector";
import * as storageTypes from "../storage/storage";
import { UpdateCheckCacheResponse, UpdateCheckRequest, UpdateCheckResponse } from "../types/rest-definitions";
import * as validationUtils from "../utils/validation";

import * as q from "q";
import Promise = q.Promise;

const METRICS_BREAKING_VERSION = "1.5.2-beta";

export interface AcquisitionConfig {
  storage: storageTypes.Storage;
  redisManager: redis.RedisManager;
}

function queryString(value: unknown, maxLength: number): string {
  return typeof value === "string" && value.length <= maxLength ? value : "";
}

function getUpdateRequest(req: express.Request): UpdateCheckRequest {
  return {
    deploymentKey: queryString(req.query.deploymentKey || req.query.deployment_key, 100),
    appVersion: queryString(req.query.appVersion || req.query.app_version, 256),
    packageHash: queryString(req.query.packageHash || req.query.package_hash, 128),
    isCompanion: queryString(req.query.isCompanion || req.query.is_companion, 5).toLowerCase() === "true",
    label: queryString(req.query.label, 32),
  };
}

function isMetricVersion(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 &&
    !value.includes(":") && (Boolean(semver.valid(value)) || /^\d+(?:\.\d+)?$/.test(value));
}

function isMetricLabel(value: unknown): value is string {
  return typeof value === "string" && /^v[1-9]\d{0,14}$/.test(value);
}

function createResponseUsingStorage(
  res: express.Response,
  storage: storageTypes.Storage,
  updateRequest: UpdateCheckRequest
): Promise<redis.CacheableResponse> {
  let originalAppVersion: string;

  // Make an exception to allow plain integer numbers e.g. "1", "2" etc.
  const isPlainIntegerNumber: boolean = /^\d+$/.test(updateRequest.appVersion);
  if (isPlainIntegerNumber) {
    originalAppVersion = updateRequest.appVersion;
    updateRequest.appVersion = originalAppVersion + ".0.0";
  }

  // Make an exception to allow missing patch versions e.g. "2.0" or "2.0-prerelease"
  const isMissingPatchVersion: boolean = /^\d+\.\d+([\+\-].*)?$/.test(updateRequest.appVersion);
  if (isMissingPatchVersion) {
    originalAppVersion = updateRequest.appVersion;
    const semverTagIndex = originalAppVersion.search(/[\+\-]/);
    if (semverTagIndex === -1) {
      updateRequest.appVersion += ".0";
    } else {
      updateRequest.appVersion = originalAppVersion.slice(0, semverTagIndex) + ".0" + originalAppVersion.slice(semverTagIndex);
    }
  }

  if (validationUtils.isValidUpdateCheckRequest(updateRequest)) {
    return storage.getPackageHistoryFromDeploymentKey(updateRequest.deploymentKey).then((packageHistory: storageTypes.Package[]) => {
      const updateObject: UpdateCheckCacheResponse = acquisitionUtils.getUpdatePackageInfo(packageHistory, updateRequest);
      if ((isMissingPatchVersion || isPlainIntegerNumber) && updateObject.originalPackage.appVersion === updateRequest.appVersion) {
        // Set the appVersion of the response to the original one with the missing patch version or plain number
        updateObject.originalPackage.appVersion = originalAppVersion;
        if (updateObject.rolloutPackage) {
          updateObject.rolloutPackage.appVersion = originalAppVersion;
        }
      }

      const cacheableResponse: redis.CacheableResponse = {
        statusCode: 200,
        body: updateObject,
      };

      return q(cacheableResponse);
    });
  } else {
    if (!validationUtils.isValidKeyField(updateRequest.deploymentKey)) {
      errorUtils.sendMalformedRequestError(
        res,
        "An update check must include a valid deployment key - please check that your app has been " +
          "configured correctly. To view available deployment keys, run 'code-push-standalone deployment ls <appName> -k'."
      );
    } else if (!validationUtils.isValidAppVersionField(updateRequest.appVersion)) {
      errorUtils.sendMalformedRequestError(
        res,
        "An update check must include a binary version that conforms to the semver standard (e.g. '1.0.0'). " +
          "The binary version is normally inferred from the App Store/Play Store version configured with your app."
      );
    } else {
      errorUtils.sendMalformedRequestError(
        res,
        "An update check must include a valid deployment key and provide a semver-compliant app version."
      );
    }

    return q<redis.CacheableResponse>(null);
  }
}

export function getHealthRouter(config: AcquisitionConfig): express.Router {
  const storage: storageTypes.Storage = config.storage;
  const redisManager: redis.RedisManager = config.redisManager;
  const router: express.Router = express.Router();

  router.get("/health", (req: express.Request, res: express.Response, next: (err?: any) => void): any => {
    storage
      .checkHealth()
      .then(() => {
        return redisManager.checkHealth();
      })
      .then(() => {
        res.status(200).send("Healthy");
      })
      .catch((error: Error) => errorUtils.sendUnknownError(res, error, next))
      .done();
  });

  return router;
}

export function getAcquisitionRouter(config: AcquisitionConfig): express.Router {
  const storage: storageTypes.Storage = config.storage;
  const redisManager: redis.RedisManager = config.redisManager;
  const router: express.Router = express.Router();

  const updateCheck = function (newApi: boolean) {
    return function (req: express.Request, res: express.Response, next: (err?: any) => void) {
      const updateRequest = getUpdateRequest(req);
      const key = redis.Utilities.getDeploymentKeyHash(updateRequest.deploymentKey);
      const clientUniqueId = queryString(req.query.clientUniqueId || req.query.client_unique_id, 128);
      const url = JSON.stringify([updateRequest.appVersion, updateRequest.packageHash, updateRequest.isCompanion, updateRequest.label]);
      let fromCache: boolean = true;
      let redisError: Error;

      redisManager
        .getCachedResponse(key, url)
        .catch((error: Error) => {
          // Store the redis error to be thrown after we send response.
          redisError = error;
          return q<redis.CacheableResponse>(null);
        })
        .then((cachedResponse: redis.CacheableResponse) => {
          fromCache = !!cachedResponse;
          return cachedResponse || createResponseUsingStorage(res, storage, updateRequest);
        })
        .then((response: redis.CacheableResponse) => {
          if (!response) {
            return q<void>(null);
          }

          let giveRolloutPackage: boolean = false;
          const cachedResponseObject = <UpdateCheckCacheResponse>response.body;
          if (cachedResponseObject.rolloutPackage && clientUniqueId) {
            const releaseSpecificString: string =
              cachedResponseObject.rolloutPackage.label || cachedResponseObject.rolloutPackage.packageHash;
            giveRolloutPackage = rolloutSelector.isSelectedForRollout(
              clientUniqueId,
              cachedResponseObject.rollout,
              releaseSpecificString
            );
          }

          const updateCheckBody: { updateInfo: UpdateCheckResponse } = {
            updateInfo: giveRolloutPackage ? cachedResponseObject.rolloutPackage : cachedResponseObject.originalPackage,
          };

          // Change in new API
          updateCheckBody.updateInfo.target_binary_range = updateCheckBody.updateInfo.appVersion;

          res.locals.fromCache = fromCache;
          res.status(response.statusCode).send(newApi ? utils.convertObjectToSnakeCase(updateCheckBody) : updateCheckBody);

          // Update REDIS cache after sending the response so that we don't block the request.
          if (!fromCache) {
            return redisManager.setCachedResponse(key, url, response);
          }
        })
        .then(() => {
          if (redisError) {
            throw redisError;
          }
        })
        .catch((error: storageTypes.StorageError) => errorUtils.restErrorHandler(res, error, next))
        .done();
    };
  };

  function knownMetricTarget(deploymentKey: string, label?: string): Promise<void> {
    if (!label) return storage.getDeploymentInfo(deploymentKey).then(() => {});
    return storage.getPackageHistoryFromDeploymentKey(deploymentKey).then((history) => {
      if (!history.some((release) => release.label === label)) {
        throw errorUtils.restError(errorUtils.ErrorCode.NotFound, "Unknown release label");
      }
    });
  }

  const reportStatusDeploy: express.RequestHandler = (req, res, next) => {
    const body = req.body || {};
    const deploymentKey = body.deploymentKey ?? body.deployment_key;
    const appVersion = body.appVersion ?? body.app_version;
    const label = body.label == null || body.label === "" ? undefined : body.label;
    const status = body.status;
    const previousDeploymentKey = body.previousDeploymentKey ?? body.previous_deployment_key ?? deploymentKey;
    const previousLabel = body.previousLabelOrAppVersion ?? body.previous_label_or_app_version;
    const clientUniqueId = queryString(body.clientUniqueId ?? body.client_unique_id, 128);

    const sdkVersion = restHeaders.getSdkVersion(req);
    const modernSdk = semver.valid(sdkVersion) && semver.gte(sdkVersion, METRICS_BREAKING_VERSION);
    if (
      !validationUtils.isValidKeyField(deploymentKey) || !isMetricVersion(appVersion) ||
      (label !== undefined && (!isMetricLabel(label) || !redis.Utilities.isValidDeploymentStatus(status))) ||
      (!modernSdk && !clientUniqueId)
    ) {
      return errorUtils.sendMalformedRequestError(res, "A valid deployment key, app version and release status are required.");
    }

    knownMetricTarget(deploymentKey, label)
      .then((): Promise<void> => {
        if (modernSdk && label && status === redis.DEPLOYMENT_FAILED) {
          return redisManager.incrementLabelStatusCount(deploymentKey, label, status);
        }

        if (modernSdk) {
          const recordUpdate = (previousIsKnown: boolean) => redisManager.recordUpdate(
            deploymentKey, label || appVersion, previousIsKnown ? previousDeploymentKey : undefined,
            previousIsKnown ? previousLabel : undefined
          );
          const previous = validationUtils.isValidKeyField(previousDeploymentKey) &&
            (isMetricLabel(previousLabel) || isMetricVersion(previousLabel))
            ? knownMetricTarget(previousDeploymentKey, isMetricLabel(previousLabel) ? previousLabel : undefined)
              .then(() => true, (err: storageTypes.StorageError | errorUtils.RestError) => {
                if (err.code === storageTypes.ErrorCode.NotFound || err.code === errorUtils.ErrorCode.NotFound) return false;
                throw err;
              })
            : q(false);

          return previous.then(recordUpdate).then(() => {
            if (clientUniqueId && validationUtils.isValidKeyField(previousDeploymentKey)) {
              return redisManager.removeDeploymentKeyClientActiveLabel(previousDeploymentKey, clientUniqueId);
            }
          });
        }

        return redisManager.getCurrentActiveLabel(deploymentKey, clientUniqueId).then((currentVersionLabel) => {
          if (label && label !== currentVersionLabel) {
            return redisManager.incrementLabelStatusCount(deploymentKey, label, status).then(() => {
              if (status === redis.DEPLOYMENT_SUCCEEDED) {
                return redisManager.updateActiveAppForClient(deploymentKey, clientUniqueId, label, currentVersionLabel);
              }
            });
          }
          if (!label && appVersion !== currentVersionLabel) {
            return redisManager.updateActiveAppForClient(deploymentKey, clientUniqueId, appVersion, appVersion);
          }
        });
      })
      .then(() => res.sendStatus(200))
      .catch((err: storageTypes.StorageError) => errorUtils.restErrorHandler(res, err, next))
      .done();
  };

  const reportStatusDownload: express.RequestHandler = (req, res, next) => {
    const body = req.body || {};
    const deploymentKey = body.deploymentKey ?? body.deployment_key;
    const label = body.label;
    if (!validationUtils.isValidKeyField(deploymentKey) || !isMetricLabel(label)) {
      return errorUtils.sendMalformedRequestError(res, "A valid deployment key and release label are required.");
    }

    knownMetricTarget(deploymentKey, label)
      .then(() => redisManager.incrementLabelStatusCount(deploymentKey, label, redis.DOWNLOADED))
      .then(() => res.sendStatus(200))
      .catch((err: storageTypes.StorageError) => errorUtils.restErrorHandler(res, err, next))
      .done();
  };

  router.get("/updateCheck", updateCheck(false));
  router.get("/v0.1/public/codepush/update_check", updateCheck(true));

  router.post("/reportStatus/deploy", reportStatusDeploy);
  router.post("/v0.1/public/codepush/report_status/deploy", reportStatusDeploy);

  router.post("/reportStatus/download", reportStatusDownload);
  router.post("/v0.1/public/codepush/report_status/download", reportStatusDownload);

  return router;
}
