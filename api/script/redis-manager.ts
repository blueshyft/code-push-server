// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as express from "express";
import * as q from "q";
import * as redis from "redis";

import Promise = q.Promise;

export const DEPLOYMENT_SUCCEEDED = "DeploymentSucceeded";
export const DEPLOYMENT_FAILED = "DeploymentFailed";
export const ACTIVE = "Active";
export const DOWNLOADED = "Downloaded";

export interface CacheableResponse {
  statusCode: number;
  body: any;
}

export interface DeploymentMetrics {
  [labelStatus: string]: number;
}

export module Utilities {
  export function isValidDeploymentStatus(status: string): boolean {
    return status === DEPLOYMENT_SUCCEEDED || status === DEPLOYMENT_FAILED || status === DOWNLOADED;
  }

  export function getLabelStatusField(label: string, status: string): string {
    if (isValidDeploymentStatus(status)) {
      return label + ":" + status;
    } else {
      return null;
    }
  }

  export function getLabelActiveCountField(label: string): string {
    if (label) {
      return label + ":" + ACTIVE;
    } else {
      return null;
    }
  }

  export function getDeploymentKeyHash(deploymentKey: string): string {
    return "deploymentKey:" + deploymentKey;
  }

  export function getDeploymentKeyLabelsHash(deploymentKey: string): string {
    return "deploymentKeyLabels:" + deploymentKey;
  }

  export function getDeploymentKeyClientsHash(deploymentKey: string): string {
    return "deploymentKeyClients:" + deploymentKey;
  }
}

// Admission and the write happen atomically, even when reports arrive concurrently.
const WRITE_CACHE_FIELD = `
  if redis.call('HEXISTS', KEYS[1], ARGV[3]) == 1 or redis.call('HLEN', KEYS[1]) < tonumber(ARGV[1]) then
    redis.call('HSET', KEYS[1], ARGV[3], ARGV[4])
    if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
  end
`;

const INCREMENT_METRIC_FIELDS = `
  for i = 3, #ARGV, 2 do
    if redis.call('HEXISTS', KEYS[1], ARGV[i]) == 1 or redis.call('HLEN', KEYS[1]) < tonumber(ARGV[1]) then
      redis.call('HINCRBY', KEYS[1], ARGV[i], ARGV[i + 1])
    end
  end
  redis.call('EXPIRE', KEYS[1], ARGV[2])
`;

const UPDATE_CLIENT_METRICS = `
  local current = redis.call('HGET', KEYS[2], ARGV[5])
  if not current and redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[3]) then return end
  redis.call('HSET', KEYS[2], ARGV[5], ARGV[4])
  redis.call('EXPIRE', KEYS[2], ARGV[2])
  local function record(field, amount)
    if redis.call('HEXISTS', KEYS[1], field) == 1 or redis.call('HLEN', KEYS[1]) < tonumber(ARGV[1]) then
      redis.call('HINCRBY', KEYS[1], field, amount)
    end
  end
  local previous = current or ARGV[6]
  if ARGV[4] ~= previous then
    record(ARGV[4] .. ':Active', 1)
    if previous ~= '' then record(previous .. ':Active', -1) end
  end
  redis.call('EXPIRE', KEYS[1], ARGV[2])
`;

class PromisifiedRedisClient {
  // An incomplete set of promisified versions of the original redis methods
  public del: (...key: string[]) => Promise<number> = null;
  public eval: (script: string, keyCount: number, ...args: Array<string | number>) => Promise<unknown> = null;
  public hdel: (key: string, field: string) => Promise<number> = null;
  public hget: (key: string, field: string) => Promise<string> = null;
  public hgetall: (key: string) => Promise<any> = null;
  public ping: (payload?: any) => Promise<any> = null;
  public quit: () => Promise<void> = null;
  public select: (databaseNumber: number) => Promise<void> = null;
  public set: (key: string, value: string) => Promise<void> = null;

  constructor(redisClient: redis.RedisClient) {
    for (const functionName in this) {
      if (this.hasOwnProperty(functionName) && (<any>this)[functionName] === null) {
        const originalFunction = (<any>redisClient)[functionName];
        assert(!!originalFunction, "Binding a function that does not exist: " + functionName);
        (<any>this)[functionName] = q.nbind(originalFunction, redisClient);
      }
    }
  }
}

export class RedisManager {
  private static DEFAULT_EXPIRY: number = 3600; // one hour, specified in seconds
  private static METRICS_DB: number = 1;
  private static MAX_CACHED_RESPONSES = 256;
  private static MAX_METRIC_FIELDS = 4096;
  private static MAX_TRACKED_CLIENTS = 16384;
  private static METRICS_EXPIRY = 90 * 24 * 60 * 60;

  private _opsClient: redis.RedisClient;
  private _promisifiedOpsClient: PromisifiedRedisClient;
  private _metricsClient: redis.RedisClient;
  private _promisifiedMetricsClient: PromisifiedRedisClient;
  private _setupMetricsClientPromise: Promise<void>;

  constructor() {
    if (process.env.REDIS_HOST && process.env.REDIS_PORT) {
      const redisConfig: { host: string; port: string; auth_pass?: string; [key: string]: any } = {
        host: process.env.REDIS_HOST,
        port: process.env.REDIS_PORT,
        connectTimeout: 10000,
        commandTimeout: 10000,
        keepAlive: true,
      };
      if (process.env.USE_REDIS_AUTH) {
        redisConfig.auth_pass = process.env.REDIS_KEY;
      }
      if (!process.env.REDIS_TLS_DISABLED) {
        redisConfig["tls"] = {
          rejectUnauthorized: true,
        };
      }
      this._opsClient = redis.createClient(redisConfig);
      this._metricsClient = redis.createClient(redisConfig);
      this._opsClient.on("error", (err: Error) => {
        console.error(err);
      });
      this._metricsClient.on("error", (err: Error) => {
        console.error(err);
      });

      this._promisifiedOpsClient = new PromisifiedRedisClient(this._opsClient);
      this._promisifiedMetricsClient = new PromisifiedRedisClient(this._metricsClient);
      this._setupMetricsClientPromise = this._promisifiedMetricsClient
        .select(RedisManager.METRICS_DB)
        .then(() => this._promisifiedMetricsClient.set("health", "health"));
    } else {
      console.warn("No REDIS_HOST or REDIS_PORT environment variable configured.");
    }
  }

  public get isEnabled(): boolean {
    return !!this._opsClient && !!this._metricsClient;
  }

  public checkHealth(): Promise<void> {
    if (!this.isEnabled) {
      return q.reject<void>("Redis manager is not enabled");
    }

    return q.all([this._promisifiedOpsClient.ping(), this._promisifiedMetricsClient.ping()]).spread<void>(() => {});
  }

  /**
   * Get a response from cache if possible, otherwise return null.
   * @param expiryKey: An identifier to get cached response if not expired
   * @param url: The url of the request to cache
   * @return The object of type CacheableResponse
   */
  public getCachedResponse(expiryKey: string, url: string): Promise<CacheableResponse> {
    if (!this.isEnabled) {
      return q<CacheableResponse>(null);
    }

    return this._promisifiedOpsClient.hget(expiryKey, url).then((serializedResponse: string): Promise<CacheableResponse> => {
      if (serializedResponse) {
        const response = <CacheableResponse>JSON.parse(serializedResponse);
        return q<CacheableResponse>(response);
      } else {
        return q<CacheableResponse>(null);
      }
    });
  }

  /**
   * Set a response in redis cache for given expiryKey and url.
   * @param expiryKey: An identifier that you can later use to expire the cached response
   * @param url: The url of the request to cache
   * @param response: The response to cache
   */
  public setCachedResponse(expiryKey: string, url: string, response: CacheableResponse): Promise<void> {
    if (!this.isEnabled) {
      return q<void>(null);
    }

    return this._promisifiedOpsClient.eval(
      WRITE_CACHE_FIELD, 1, expiryKey, RedisManager.MAX_CACHED_RESPONSES,
      RedisManager.DEFAULT_EXPIRY, url, JSON.stringify(response)
    ).then(() => {});
  }

  private incrementMetrics(deploymentKey: string, fields: Array<string | number>): Promise<void> {
    const hash = Utilities.getDeploymentKeyLabelsHash(deploymentKey);
    return this._setupMetricsClientPromise.then(() => this._promisifiedMetricsClient.eval(
      INCREMENT_METRIC_FIELDS, 1, hash, RedisManager.MAX_METRIC_FIELDS,
      RedisManager.METRICS_EXPIRY, ...fields
    )).then(() => {});
  }

  public incrementLabelStatusCount(deploymentKey: string, label: string, status: string): Promise<void> {
    if (!this.isEnabled) return q<void>(null);
    return this.incrementMetrics(deploymentKey, [Utilities.getLabelStatusField(label, status), 1]);
  }

  public clearMetricsForDeploymentKey(deploymentKey: string): Promise<void> {
    if (!this.isEnabled) {
      return q(<void>null);
    }

    return this._setupMetricsClientPromise
      .then(() =>
        this._promisifiedMetricsClient.del(
          Utilities.getDeploymentKeyLabelsHash(deploymentKey),
          Utilities.getDeploymentKeyClientsHash(deploymentKey)
        )
      )
      .then(() => {});
  }

  // Promised return value will look something like
  // { "v1:DeploymentSucceeded": 123, "v1:DeploymentFailed": 4, "v1:Active": 123 ... }
  public getMetricsWithDeploymentKey(deploymentKey: string): Promise<DeploymentMetrics> {
    if (!this.isEnabled) {
      return q(<DeploymentMetrics>null);
    }

    return this._setupMetricsClientPromise
      .then(() => this._promisifiedMetricsClient.hgetall(Utilities.getDeploymentKeyLabelsHash(deploymentKey)))
      .then((metrics) => {
        // Redis returns numerical values as strings, handle parsing here.
        if (metrics) {
          Object.keys(metrics).forEach((metricField) => {
            if (!isNaN(metrics[metricField])) {
              metrics[metricField] = +metrics[metricField];
            }
          });
        }

        return <DeploymentMetrics>metrics;
      });
  }

  public recordUpdate(currentDeploymentKey: string, currentLabel: string, previousDeploymentKey?: string, previousLabel?: string) {
    if (!this.isEnabled) {
      return q(<void>null);
    }

    const increments = [this.incrementMetrics(currentDeploymentKey, [
      Utilities.getLabelActiveCountField(currentLabel), 1,
      Utilities.getLabelStatusField(currentLabel, DEPLOYMENT_SUCCEEDED), 1,
    ])];
    if (previousDeploymentKey && previousLabel) {
      increments.push(this.incrementMetrics(previousDeploymentKey, [Utilities.getLabelActiveCountField(previousLabel), -1]));
    }
    return q.all(increments).then(() => {});
  }

  public removeDeploymentKeyClientActiveLabel(deploymentKey: string, clientUniqueId: string) {
    if (!this.isEnabled) {
      return q(<void>null);
    }

    return this._setupMetricsClientPromise
      .then(() => {
        const deploymentKeyClientsHash: string = Utilities.getDeploymentKeyClientsHash(deploymentKey);
        return this._promisifiedMetricsClient.hdel(deploymentKeyClientsHash, clientUniqueId);
      })
      .then(() => {});
  }

  public invalidateCache(expiryKey: string): Promise<void> {
    if (!this.isEnabled) return q(<void>null);

    return this._promisifiedOpsClient.del(expiryKey).then(() => {});
  }

  // For unit tests only
  public close(): Promise<void> {
    const promiseChain: Promise<void> = q(<void>null);
    if (!this._opsClient && !this._metricsClient) return promiseChain;

    return promiseChain
      .then(() => this._opsClient && this._promisifiedOpsClient.quit())
      .then(() => this._metricsClient && this._promisifiedMetricsClient.quit())
      .then(() => <void>null);
  }

  /* deprecated */
  public getCurrentActiveLabel(deploymentKey: string, clientUniqueId: string): Promise<string> {
    if (!this.isEnabled) {
      return q(<string>null);
    }

    return this._setupMetricsClientPromise.then(() =>
      this._promisifiedMetricsClient.hget(Utilities.getDeploymentKeyClientsHash(deploymentKey), clientUniqueId)
    );
  }

  /* deprecated */
  public updateActiveAppForClient(deploymentKey: string, clientUniqueId: string, toLabel: string, fromLabel?: string): Promise<void> {
    if (!this.isEnabled) {
      return q(<void>null);
    }

    return this._setupMetricsClientPromise.then(() => this._promisifiedMetricsClient.eval(
      UPDATE_CLIENT_METRICS, 2, Utilities.getDeploymentKeyLabelsHash(deploymentKey),
      Utilities.getDeploymentKeyClientsHash(deploymentKey), RedisManager.MAX_METRIC_FIELDS,
      RedisManager.METRICS_EXPIRY, RedisManager.MAX_TRACKED_CLIENTS, toLabel, clientUniqueId, fromLabel || ""
    )).then(() => {});
  }
}
