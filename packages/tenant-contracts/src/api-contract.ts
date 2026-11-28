// Canonical public HTTP schema; generated from the approved API surface.
export const tenantApiOpenApi = {
  "openapi": "3.1.0",
  "info": {
    "title": "Tenant Management API",
    "version": "0.1.0"
  },
  "servers": [
    {
      "url": "/"
    }
  ],
  "security": [
    {
      "bearerAuth": []
    }
  ],
  "paths": {
    "/api/v1/jobs/{jobId}": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "jobId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_jobs_jobId_",
        "summary": "按原主体当前资格查询工作流"
      }
    },
    "/api/v1/tenants/{tenantId}/archive": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": { "$ref": "#/components/schemas/VersionAction" }
            }
          }
        },
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_archive",
        "summary": "archive"
      }
    },
    "/api/v1/platform/resources/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Resource"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_platform_resources_recordId_",
        "summary": "平台更新resources",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ResourceInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Resource"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_platform_resources_recordId_",
        "summary": "平台删除resources"
      }
    },
    "/api/v1/tenants/{tenantId}/purge-jobs": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_purge_jobs",
        "summary": "两步确认后开始清理",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/PurgeInput"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/tree": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          },
          {
            "schema": {
              "type": "string",
              "enum": [
                "children",
                "descendants",
                "ancestors"
              ]
            },
            "name": "relation",
            "in": "query",
            "required": true
          },
          {
            "schema": {
              "type": "boolean",
              "default": false
            },
            "name": "includeSelf",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TenantPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_tree",
        "summary": "明确relation与includeSelf的树查询"
      }
    },
    "/api/v1/tenants/{tenantId}/administrators": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Administrator"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_administrators",
        "summary": "创建administrators",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/AdminInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AdministratorPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_administrators",
        "summary": "查询administrators"
      }
    },
    "/api/v1/tenants/{tenantId}/effective-configs": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ResolvedConfigPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_effective_configs",
        "summary": "查询值及来源，secret不返回值"
      }
    },
    "/api/v1/tenants/{tenantId}/access-grants/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AccessGrant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_access_grants_recordId_",
        "summary": "版本校验更新access-grants",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/GrantInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AccessGrant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_access_grants_recordId_",
        "summary": "授权后删除access-grants"
      }
    },
    "/api/v1/tenants/{tenantId}/module-routes": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ModuleRoute"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_module_routes",
        "summary": "创建module-routes",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/RouteInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ModuleRoutePage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_module_routes",
        "summary": "查询module-routes"
      }
    },
    "/api/v1/tenants/{tenantId}/deactivate": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": { "$ref": "#/components/schemas/VersionAction" }
            }
          }
        },
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_deactivate",
        "summary": "deactivate"
      }
    },
    "/api/v1/tenants/{tenantId}/move-previews": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/MovePreview"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_move_previews",
        "summary": "生成迁移授权delta与planHash",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MovePreviewInput"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/configs": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ConfigNode"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_configs",
        "summary": "创建configs",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ConfigInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ConfigNodePage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_configs",
        "summary": "查询configs"
      }
    },
    "/api/v1/tenants/{tenantId}/audit": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          },
          {
            "name": "action",
            "in": "query",
            "schema": { "type": "string", "minLength": 1, "maxLength": 160 }
          },
          {
            "name": "eventType",
            "in": "query",
            "schema": { "type": "string", "minLength": 1, "maxLength": 160 }
          },
          {
            "name": "from",
            "in": "query",
            "schema": { "type": "string", "format": "date-time" }
          },
          {
            "name": "to",
            "in": "query",
            "schema": { "type": "string", "format": "date-time" }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AuditPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_audit",
        "summary": "授权范围内安全审计"
      }
    },
    "/api/v1/tenants/{tenantId}/access-grants": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AccessGrant"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_access_grants",
        "summary": "创建access-grants",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/GrantInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/AccessGrantPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_access_grants",
        "summary": "查询租户授权记录（含已撤销状态）"
      }
    },
    "/api/v1/tenants/{tenantId}/third-party-mappings/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ThirdMapping"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_third_party_mappings_recordId_",
        "summary": "版本校验更新third-party-mappings",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ThirdInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ThirdMapping"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_third_party_mappings_recordId_",
        "summary": "授权后删除third-party-mappings"
      }
    },
    "/api/v1/tenants/{tenantId}/third-party-mappings": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ThirdMapping"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_third_party_mappings",
        "summary": "创建third-party-mappings",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ThirdInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ThirdMappingPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_third_party_mappings",
        "summary": "查询third-party-mappings"
      }
    },
    "/api/v1/platform/modules": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Module"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_platform_modules",
        "summary": "平台创建modules",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ModuleInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ModulePage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_platform_modules",
        "summary": "平台查询modules"
      }
    },
    "/api/v1/tenants/{tenantId}/isolation-migrations": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": { "minLength": 1, "type": "string" }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": { "type": "integer", "minimum": 1, "default": 20, "maximum": 100 }
          },
          {
            "name": "cursor",
            "in": "query",
            "schema": { "type": "string", "maxLength": 1024 }
          }
        ],
        "responses": {
          "200": {
            "description": "授权范围内的租户隔离迁移记录页",
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/IsolationMigrationPage" } } }
          },
          "401": { "description": "受控错误401", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } },
          "403": { "description": "受控错误403", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } },
          "404": { "description": "受控错误404", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } },
          "422": { "description": "受控错误422", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } },
          "503": { "description": "受控错误503", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Error" } } } }
        },
        "operationId": "get_api_v1_tenants_tenantId_isolation_migrations",
        "summary": "查询租户隔离迁移记录"
      },
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_isolation_migrations",
        "summary": "受控切换数据隔离模式",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MigrationInput"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/restore": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": { "$ref": "#/components/schemas/VersionAction" }
            }
          }
        },
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_restore",
        "summary": "restore"
      }
    },
    "/api/v1/platform/datasources/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/DataSource"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_platform_datasources_recordId_",
        "summary": "平台更新datasources",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/DataSourceInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/DataSource"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_platform_datasources_recordId_",
        "summary": "平台删除datasources"
      }
    },
    "/api/v1/tenants/{tenantId}/members": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Member"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_members",
        "summary": "创建members",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MemberInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/MemberPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_members",
        "summary": "查询members"
      }
    },
    "/api/v1/tenants/{tenantId}": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_",
        "summary": "查询租户安全详情"
      },
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_",
        "summary": "更新可写元数据",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TenantPatch"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/members/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Member"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_members_recordId_",
        "summary": "版本校验更新members",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MemberInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Member"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_members_recordId_",
        "summary": "授权后删除members"
      }
    },
    "/api/v1/tenants": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants",
        "summary": "创建租户并开始开通",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/TenantCreate"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          },
          {
            "name": "search",
            "in": "query",
            "schema": { "type": "string", "minLength": 1, "maxLength": 100, "pattern": "\\S" }
          },
          {
            "name": "localState",
            "in": "query",
            "schema": { "type": "string", "enum": ["ACTIVE", "INACTIVE", "ARCHIVED", "PURGING", "PURGED"] }
          },
          {
            "name": "provisioningState",
            "in": "query",
            "schema": { "type": "string", "enum": ["PENDING", "PROVISIONING", "READY", "FAILED"] }
          },
          {
            "name": "isolationMode",
            "in": "query",
            "schema": { "type": "string", "enum": ["SHARED", "DEDICATED"] }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/TenantPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants",
        "summary": "按已授权管理范围查询租户"
      }
    },
    "/api/v1/platform/datasources": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/DataSource"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_platform_datasources",
        "summary": "平台创建datasources",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/DataSourceInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/DataSourcePage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_platform_datasources",
        "summary": "平台查询datasources"
      }
    },
    "/api/v1/tenants/{tenantId}/effective-third-party-mappings": {
      "get": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ThirdMappingPage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_tenants_tenantId_effective_third_party_mappings",
        "summary": "查询最近继承来源"
      }
    },
    "/api/v1/tenants/{tenantId}/administrators/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Administrator"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_administrators_recordId_",
        "summary": "版本校验更新administrators",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/AdminInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Administrator"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_administrators_recordId_",
        "summary": "授权后删除administrators"
      }
    },
    "/api/v1/platform/resources": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "201": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Resource"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_platform_resources",
        "summary": "平台创建resources",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ResourceInput"
              }
            }
          },
          "required": true
        }
      },
      "get": {
        "parameters": [
          {
            "name": "limit",
            "in": "query",
            "schema": {
              "type": "integer",
              "minimum": 1,
              "default": 20,
              "maximum": 100
            }
          },
          {
            "schema": {
              "type": "string"
            },
            "name": "cursor",
            "in": "query"
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ResourcePage"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "get_api_v1_platform_resources",
        "summary": "平台查询resources"
      }
    },
    "/api/v1/platform/modules/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Module"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_platform_modules_recordId_",
        "summary": "平台更新modules",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ModuleInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Module"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_platform_modules_recordId_",
        "summary": "平台删除modules"
      }
    },
    "/api/v1/tenants/{tenantId}/module-routes/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ModuleRoute"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_module_routes_recordId_",
        "summary": "版本校验更新module-routes",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/RouteInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ModuleRoute"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_module_routes_recordId_",
        "summary": "授权后删除module-routes"
      }
    },
    "/api/v1/tenants/{tenantId}/purge-previews": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/PurgePreview"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_purge_previews",
        "summary": "purge-previews",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/VersionAction"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/activate": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": { "$ref": "#/components/schemas/VersionAction" }
            }
          }
        },
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_activate",
        "summary": "activate"
      }
    },
    "/api/v1/tenants/{tenantId}/move": {
      "post": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "Idempotency-Key",
            "in": "header",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Tenant"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "post_api_v1_tenants_tenantId_move",
        "summary": "按预览和版本迁移子树",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/MoveInput"
              }
            }
          },
          "required": true
        }
      }
    },
    "/api/v1/tenants/{tenantId}/configs/{recordId}": {
      "patch": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "授权范围内安全DTO",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/ConfigNode"
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "patch_api_v1_tenants_tenantId_configs_recordId_",
        "summary": "版本校验更新configs",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "$ref": "#/components/schemas/ConfigInputPatch"
              }
            }
          },
          "required": true
        }
      },
      "delete": {
        "parameters": [
          {
            "required": true,
            "name": "tenantId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "recordId",
            "in": "path",
            "schema": {
              "minLength": 1,
              "type": "string"
            }
          },
          {
            "required": true,
            "name": "If-Match",
            "in": "header",
            "schema": {
              "pattern": "^\"[1-9][0-9]*\"$",
              "minLength": 1,
              "type": "string"
            }
          }
        ],
        "responses": {
          "404": {
            "description": "受控错误404",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "422": {
            "description": "受控错误422",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "401": {
            "description": "受控错误401",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "200": {
            "description": "VALUE返回删除结果；GROUP返回已删除的配置节点",
            "content": {
              "application/json": {
                "schema": {
                  "oneOf": [
                    { "$ref": "#/components/schemas/ConfigNode" },
                    { "$ref": "#/components/schemas/ConfigDeletionResult" }
                  ]
                }
              }
            }
          },
          "403": {
            "description": "受控错误403",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "503": {
            "description": "受控错误503",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "409": {
            "description": "受控错误409",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          },
          "202": {
            "description": "异步处理中，不代表完成",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/JobResult"
                }
              }
            }
          },
          "429": {
            "description": "受控错误429",
            "content": {
              "application/json": {
                "schema": {
                  "$ref": "#/components/schemas/Error"
                }
              }
            }
          }
        },
        "operationId": "delete_api_v1_tenants_tenantId_configs_recordId_",
        "summary": "授权后删除configs"
      }
    }
  },
  "components": {
    "securitySchemes": {
      "bearerAuth": {
        "type": "http",
        "bearerFormat": "adapter-defined verified identity",
        "scheme": "bearer"
      }
    },
    "schemas": {
      "JobResult": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "id",
          "state",
          "version",
          "requestId"
        ],
        "properties": {
          "state": {
            "enum": [
              "PENDING",
              "RUNNING",
              "BLOCKED_AUTH",
              "CONFLICT",
              "UNKNOWN",
              "FAILED",
              "COMPLETED"
            ],
            "type": "string"
          },
          "version": {
            "minimum": 1,
            "type": "integer"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          },
          "attempt": {
            "minimum": 0,
            "type": "integer"
          },
          "step": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "minLength": 1,
            "type": "string"
          },
          "tenantId": {
            "minLength": 1,
            "type": "string"
          },
          "error": {
            "$ref": "#/components/schemas/Error"
          }
        }
      },
      "IsolationMigrationPage": {
        "type": "object",
        "additionalProperties": false,
        "required": ["items", "nextCursor", "requestId"],
        "properties": {
          "items": { "type": "array", "items": { "$ref": "#/components/schemas/JobResult" } },
          "nextCursor": { "type": ["string", "null"] },
          "requestId": { "minLength": 1, "type": "string" }
        }
      },
      "RouteInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "moduleId",
          "alias",
          "fallbackOrder"
        ],
        "properties": {
          "sourceId": {
            "type": [
              "string",
              "null"
            ]
          },
          "isDefault": {
            "type": "boolean"
          },
          "moduleId": {
            "minLength": 1,
            "type": "string"
          },
          "alias": {
            "minLength": 1,
            "type": "string"
          },
          "poolOverride": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "fallbackOrder": {
            "enum": [
              "TENANT_FIRST",
              "MODULE_FIRST"
            ],
            "type": "string"
          }
        }
      },
      "ThirdInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "systemCode",
          "externalTenantId"
        ],
        "properties": {
          "parameterName": {
            "minLength": 1,
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "externalTenantCode": {
            "minLength": 1,
            "type": "string"
          },
          "systemName": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantName": {
            "minLength": 1,
            "type": "string"
          },
          "systemCode": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantId": {
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "MemberInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "subjectId"
        ],
        "properties": {
          "state": {
            "enum": [
              "ACTIVE",
              "INACTIVE"
            ],
            "type": "string"
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "PoolPolicy": {
        "type": "object",
        "additionalProperties": false,
        "required": [],
        "properties": {
          "minIdle": {
            "minimum": 0,
            "type": "integer"
          },
          "maxLifetimeMs": {
            "minimum": 1,
            "type": "integer"
          },
          "connectionTimeoutMs": {
            "minimum": 1,
            "type": "integer"
          },
          "maxPoolSize": {
            "minimum": 1,
            "type": "integer"
          },
          "idleTimeoutMs": {
            "minimum": 0,
            "type": "integer"
          }
        }
      },
      "MovePreviewInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "targetParentId"
        ],
        "properties": {
          "targetParentId": {
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "GrantInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "subjectId",
          "targetTenantId",
          "resource",
          "actions"
        ],
        "properties": {
          "targetTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "actions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "expiresAt": {
            "format": "date-time",
            "type": "string"
          },
          "resource": {
            "minLength": 1,
            "type": "string"
          },
          "includeDescendants": {
            "default": false,
            "type": "boolean"
          }
        }
      },
      "TenantPatch": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "expectedVersion"
        ],
        "properties": {
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "description": {
            "maxLength": 2000,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "ConfigInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "type",
          "name"
        ],
        "allOf": [
          {
            "then": {
              "required": [
                "namespace",
                "key",
                "mode"
              ]
            },
            "if": {
              "properties": {
                "type": {
                  "const": "VALUE"
                }
              }
            }
          },
          {
            "then": {
              "not": {
                "required": [
                  "value"
                ]
              }
            },
            "if": {
              "required": [
                "secretRef"
              ]
            }
          }
        ],
        "properties": {
          "key": {
            "minLength": 1,
            "type": "string"
          },
          "value": {},
          "mode": {
            "enum": [
              "SET",
              "CLEAR"
            ],
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "namespace": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "enum": [
              "GROUP",
              "VALUE"
            ],
            "type": "string"
          },
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "MigrationInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "isolationMode",
          "expectedVersion"
        ],
        "properties": {
          "isolationMode": {
            "enum": [
              "SHARED",
              "DEDICATED"
            ],
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          },
          "sourceId": {
            "description": "Untrusted target source request. The host resolver must validate it against host policy before use.",
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "PurgeInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "expectedVersion",
          "confirmationId",
          "confirmTenantId"
        ],
        "properties": {
          "confirmTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "confirmationId": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "MoveInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "targetParentId",
          "planHash",
          "expectedVersion"
        ],
        "properties": {
          "planHash": {
            "minLength": 1,
            "type": "string"
          },
          "targetParentId": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "TenantCreate": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "name",
          "isolationMode"
        ],
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "existingSourceId": {
            "minLength": 1,
            "type": "string"
          },
          "isolationMode": {
            "enum": [
              "SHARED",
              "DEDICATED"
            ],
            "type": "string"
          }
        }
      },
      "ResourceInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "code",
          "label",
          "type",
          "clientType"
        ],
        "properties": {
          "glyph": {
            "minLength": 1,
            "type": "string"
          },
          "label": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "icon": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "enum": [
              "MENU",
              "ACTION"
            ],
            "type": "string"
          },
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "clientType": {
            "minLength": 1,
            "type": "string"
          },
          "pagePath": {
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "Error": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "code",
          "message",
          "requestId",
          "retryable"
        ],
        "properties": {
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          },
          "message": {
            "minLength": 1,
            "type": "string"
          },
          "retryable": {
            "type": "boolean"
          }
        }
      },
      "VersionAction": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "expectedVersion"
        ],
        "properties": {
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "AdminInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "subjectId",
          "managementActions"
        ],
        "properties": {
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "managementActions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          }
        }
      },
      "DataSourceInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "name",
          "adapterType",
          "secretRef"
        ],
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "adapterType": {
            "enum": [
              "POSTGRES"
            ],
            "type": "string"
          },
          "poolPolicy": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          }
        }
      },
      "ModuleInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "code",
          "name"
        ],
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "minimum": 1,
            "type": "integer"
          },
          "serviceName": {
            "minLength": 1,
            "type": "string"
          }
        }
      },
      "DataSource": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "secretConfigured": {
            "type": "boolean"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "poolPolicy": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "adapterType": {
            "enum": [
              "POSTGRES"
            ],
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "DataSourcePage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/DataSource"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "AccessGrant": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "targetTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "expiresAt": {
            "format": "date-time",
            "type": "string"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "includeDescendants": {
            "default": false,
            "type": "boolean"
          },
          "actions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          },
          "resource": {
            "minLength": 1,
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "type": "string"
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "AccessGrantPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/AccessGrant"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "ConfigNode": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "secretConfigured": {
            "type": "boolean"
          },
          "value": {},
          "state": {
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "type": {
            "enum": [
              "GROUP",
              "VALUE"
            ],
            "type": "string"
          },
          "mode": {
            "enum": [
              "SET",
              "CLEAR"
            ],
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "namespace": {
            "minLength": 1,
            "type": "string"
          },
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "key": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "id",
          "version",
          "state",
          "secretConfigured"
        ],
        "allOf": [
          {
            "then": {
              "not": {
                "required": [
                  "value"
                ]
              }
            },
            "if": {
              "properties": {
                "secretConfigured": {
                  "const": true
                }
              },
              "required": [
                "secretConfigured"
              ]
            }
          }
        ]
      },
      "ConfigDeletionResult": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "id": { "minLength": 1, "type": "string" },
          "deleted": { "const": true },
          "requestId": { "minLength": 1, "type": "string" }
        },
        "required": ["id", "deleted", "requestId"]
      },
      "ConfigNodePage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/ConfigNode"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "Resource": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "state": {
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "glyph": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "pagePath": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "enum": [
              "MENU",
              "ACTION"
            ],
            "type": "string"
          },
          "label": {
            "minLength": 1,
            "type": "string"
          },
          "clientType": {
            "minLength": 1,
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "icon": {
            "minLength": 1,
            "type": "string"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "ResourcePage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Resource"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "Tenant": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "depth": {
            "type": "integer",
            "minimum": 0
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "blockingAncestorId": {
            "type": [
              "string",
              "null"
            ]
          },
          "description": {
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "isolationMode": {
            "type": "string",
            "enum": [
              "SHARED",
              "DEDICATED"
            ]
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "localState": {
            "type": "string",
            "enum": [
              "ACTIVE",
              "INACTIVE",
              "ARCHIVED",
              "PURGING",
              "PURGED"
            ]
          },
          "provisioningState": {
            "type": "string",
            "enum": [
              "PENDING",
              "PROVISIONING",
              "READY",
              "FAILED"
            ]
          },
          "leaf": {
            "type": "boolean"
          },
          "effectiveActive": {
            "type": "boolean"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "provisioningJobId": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "required": [
          "id",
          "version",
          "name",
          "localState",
          "provisioningState",
          "effectiveActive"
        ]
      },
      "TenantPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Tenant"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "ModuleRoute": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "isDefault": {
            "type": "boolean"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "alias": {
            "minLength": 1,
            "type": "string"
          },
          "moduleId": {
            "minLength": 1,
            "type": "string"
          },
          "fallbackOrder": {
            "enum": [
              "TENANT_FIRST",
              "MODULE_FIRST"
            ],
            "type": "string"
          },
          "matchedRule": {
            "enum": [
              "EXACT",
              "TENANT_DEFAULT",
              "MODULE_DEFAULT"
            ],
            "type": "string",
            "description": "当前已发布到数据面的binding规则；未发布或binding版本已变化时省略。"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "type": "string"
          },
          "sourceId": {
            "type": [
              "string",
              "null"
            ]
          },
          "poolOverride": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "ModuleRoutePage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/ModuleRoute"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "ThirdMapping": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "secretConfigured": {
            "type": "boolean"
          },
          "systemCode": {
            "minLength": 1,
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          },
          "parameterName": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "description": {
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "systemName": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantName": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantCode": {
            "minLength": 1,
            "type": "string"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "state": {
            "type": "string"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "ThirdMappingPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/ThirdMapping"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "Member": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "enum": [
              "ACTIVE",
              "INACTIVE"
            ],
            "type": "string"
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "MemberPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Member"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "Administrator": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "managementActions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "type": "string"
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "AdministratorPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Administrator"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "Module": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "serviceName": {
            "minLength": 1,
            "type": "string"
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "id": {
            "minLength": 1,
            "type": "string"
          },
          "createdAt": {
            "type": "string",
            "format": "date-time"
          },
          "state": {
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          },
          "updatedAt": {
            "type": "string",
            "format": "date-time"
          }
        },
        "required": [
          "id",
          "version",
          "state"
        ]
      },
      "ModulePage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/Module"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "ResolvedConfig": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "sourceScope": {
            "type": "string",
            "enum": [
              "PLATFORM",
              "TENANT",
              "NONE"
            ]
          },
          "value": {},
          "key": {
            "minLength": 1,
            "type": "string"
          },
          "inheritancePath": {
            "type": "array",
            "items": {
              "minLength": 1,
              "type": "string"
            }
          },
          "namespace": {
            "minLength": 1,
            "type": "string"
          },
          "secretConfigured": {
            "type": "boolean"
          },
          "configVersion": {
            "type": "integer",
            "minimum": 1
          },
          "originNodeId": {
            "type": [
              "string",
              "null"
            ]
          },
          "mode": {
            "type": "string",
            "enum": [
              "SET",
              "CLEAR",
              "UNSET"
            ]
          },
          "sourceTenantId": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "required": [
          "namespace",
          "key",
          "mode",
          "sourceScope",
          "inheritancePath",
          "configVersion",
          "secretConfigured"
        ],
        "allOf": [
          {
            "then": {
              "not": {
                "required": [
                  "value"
                ]
              }
            },
            "if": {
              "properties": {
                "secretConfigured": {
                  "const": true
                }
              },
              "required": [
                "secretConfigured"
              ]
            }
          }
        ]
      },
      "ResolvedConfigPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/ResolvedConfig"
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "MovePreview": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "targetParentId": {
            "minLength": 1,
            "type": "string"
          },
          "movedTenantCount": {
            "type": "integer",
            "minimum": 1,
            "description": "受影响的源租户及全部后代数量。"
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          },
          "planHash": {
            "minLength": 1,
            "type": "string"
          },
          "treeVersion": {
            "type": "integer",
            "minimum": 1
          },
          "grantLoss": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/AccessGrant"
            }
          },
          "grantExpansion": {
            "type": "array",
            "items": {
              "$ref": "#/components/schemas/AccessGrant"
            }
          },
          "configurationChanges": {
            "type": "array",
            "description": "迁移前后有效配置来源的逐租户变化；不包含配置值或SecretRef。",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "properties": {
                "tenantId": { "minLength": 1, "type": "string" },
                "namespace": { "minLength": 1, "type": "string" },
                "key": { "minLength": 1, "type": "string" },
                "before": {
                  "type": "object", "additionalProperties": false,
                  "properties": {
                    "scope": { "type": "string", "enum": ["NONE", "PLATFORM", "TENANT"] },
                    "sourceTenantId": { "type": ["string", "null"] },
                    "secretConfigured": { "type": "boolean" }
                  },
                  "required": ["scope", "sourceTenantId", "secretConfigured"],
                  "allOf": [
                    { "if": { "properties": { "scope": { "const": "NONE" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "type": "null" }, "secretConfigured": { "const": false } } } },
                    { "if": { "properties": { "scope": { "const": "PLATFORM" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "type": "null" } } } },
                    { "if": { "properties": { "scope": { "const": "TENANT" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "minLength": 1, "type": "string" } } } }
                  ]
                },
                "after": {
                  "type": "object", "additionalProperties": false,
                  "properties": {
                    "scope": { "type": "string", "enum": ["NONE", "PLATFORM", "TENANT"] },
                    "sourceTenantId": { "type": ["string", "null"] },
                    "secretConfigured": { "type": "boolean" }
                  },
                  "required": ["scope", "sourceTenantId", "secretConfigured"],
                  "allOf": [
                    { "if": { "properties": { "scope": { "const": "NONE" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "type": "null" }, "secretConfigured": { "const": false } } } },
                    { "if": { "properties": { "scope": { "const": "PLATFORM" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "type": "null" } } } },
                    { "if": { "properties": { "scope": { "const": "TENANT" } }, "required": ["scope"] }, "then": { "properties": { "sourceTenantId": { "minLength": 1, "type": "string" } } } }
                  ]
                }
              },
              "required": ["tenantId", "namespace", "key", "before", "after"]
            }
          },
          "administratorChanges": {
            "type": "array",
            "description": "SUBTREE管理员授权对受影响子树的覆盖扩张或收缩；平台级授权不因树移动改变。",
            "items": {
              "type": "object", "additionalProperties": false,
              "properties": {
                "id": { "minLength": 1, "type": "string" },
                "subjectId": { "minLength": 1, "type": "string" },
                "scopeTenantId": { "minLength": 1, "type": "string" },
                "actions": { "type": "array", "minItems": 1, "items": { "minLength": 1, "type": "string" } },
                "direction": { "type": "string", "enum": ["EXPANDS", "CONTRACTS"] },
                "affectedTenantCount": { "type": "integer", "minimum": 1 }
              },
              "required": ["id", "subjectId", "scopeTenantId", "actions", "direction", "affectedTenantCount"]
            }
          },
          "expiresAt": {
            "type": "string",
            "format": "date-time"
          },
          "sourceTenantId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "planHash",
          "sourceTenantId",
          "targetParentId",
          "movedTenantCount",
          "treeVersion",
          "expiresAt",
          "grantExpansion",
          "grantLoss",
          "configurationChanges",
          "administratorChanges",
          "requestId"
        ]
      },
      "PurgePreview": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "confirmationId": {
            "minLength": 1,
            "type": "string"
          },
          "eligibleAt": {
            "type": "string",
            "format": "date-time"
          },
          "version": {
            "type": "integer",
            "minimum": 1
          },
          "tenantId": {
            "minLength": 1,
            "type": "string"
          },
          "expiresAt": {
            "type": "string",
            "format": "date-time"
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "confirmationId",
          "tenantId",
          "version",
          "eligibleAt",
          "expiresAt",
          "requestId"
        ]
      },
      "AuditPage": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "items": {
            "type": "array",
            "items": {
              "additionalProperties": false,
              "type": "object",
              "properties": {
                "occurredAt": {
                  "type": "string",
                  "format": "date-time"
                },
                "eventId": {
                  "minLength": 1,
                  "type": "string"
                },
                "action": {
                  "minLength": 1,
                  "type": "string"
                },
                "actorId": {
                  "minLength": 1,
                  "type": "string"
                },
                "requestId": {
                  "minLength": 1,
                  "type": "string"
                },
                "targetId": {
                  "minLength": 1,
                  "type": "string"
                }
              },
              "required": [
                "eventId",
                "actorId",
                "action",
                "targetId",
                "occurredAt"
              ]
            }
          },
          "nextCursor": {
            "type": [
              "string",
              "null"
            ]
          },
          "requestId": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "items",
          "nextCursor",
          "requestId"
        ]
      },
      "ResourceInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "icon": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "clientType": {
            "minLength": 1,
            "type": "string"
          },
          "glyph": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "enum": [
              "MENU",
              "ACTION"
            ],
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "pagePath": {
            "minLength": 1,
            "type": "string"
          },
          "label": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "GrantInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "targetTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "expiresAt": {
            "format": "date-time",
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "resource": {
            "minLength": 1,
            "type": "string"
          },
          "includeDescendants": {
            "default": false,
            "type": "boolean"
          },
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "actions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "ThirdInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "externalTenantName": {
            "minLength": 1,
            "type": "string"
          },
          "externalTenantCode": {
            "minLength": 1,
            "type": "string"
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "externalTenantId": {
            "minLength": 1,
            "type": "string"
          },
          "parameterName": {
            "minLength": 1,
            "type": "string"
          },
          "systemCode": {
            "minLength": 1,
            "type": "string"
          },
          "description": {
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "systemName": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "DataSourceInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "poolPolicy": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "adapterType": {
            "enum": [
              "POSTGRES"
            ],
            "type": "string"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "MemberInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "state": {
            "enum": [
              "ACTIVE",
              "INACTIVE"
            ],
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "AdminInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "subjectId": {
            "minLength": 1,
            "type": "string"
          },
          "managementActions": {
            "type": "array",
            "minItems": 1,
            "items": {
              "minLength": 1,
              "type": "string"
            },
            "uniqueItems": true
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "ModuleInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "code": {
            "minLength": 1,
            "type": "string"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "serviceName": {
            "minLength": 1,
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "name": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "RouteInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "properties": {
          "isDefault": {
            "type": "boolean"
          },
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "moduleId": {
            "minLength": 1,
            "type": "string"
          },
          "fallbackOrder": {
            "enum": [
              "TENANT_FIRST",
              "MODULE_FIRST"
            ],
            "type": "string"
          },
          "alias": {
            "minLength": 1,
            "type": "string"
          },
          "poolOverride": {
            "$ref": "#/components/schemas/PoolPolicy"
          },
          "sourceId": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "required": [
          "expectedVersion"
        ]
      },
      "ConfigInputPatch": {
        "additionalProperties": false,
        "type": "object",
        "allOf": [
          {
            "then": {
              "not": {
                "required": [
                  "value"
                ]
              }
            },
            "if": {
              "required": [
                "secretRef"
              ]
            }
          }
        ],
        "properties": {
          "parentId": {
            "type": [
              "string",
              "null"
            ]
          },
          "secretRef": {
            "writeOnly": true,
            "type": "string"
          },
          "key": {
            "minLength": 1,
            "type": "string"
          },
          "namespace": {
            "minLength": 1,
            "type": "string"
          },
          "type": {
            "enum": [
              "GROUP",
              "VALUE"
            ],
            "type": "string"
          },
          "mode": {
            "enum": [
              "SET",
              "CLEAR"
            ],
            "type": "string"
          },
          "orderKey": {
            "minLength": 1,
            "type": "string"
          },
          "value": {},
          "expectedVersion": {
            "type": "integer",
            "minimum": 1
          },
          "name": {
            "minLength": 1,
            "type": "string"
          }
        },
        "required": [
          "expectedVersion"
        ]
      }
    }
  }
} as const;

// Runtime validators and operation dispatch share this canonical document; callers use
// getTenantApiOpenApi() when they need a mutable copy for tooling.
deepFreezeJson(tenantApiOpenApi);

function deepFreezeJson(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreezeJson(child);
}
