import { getWorkflowContext, isWorkflowStopping } from '../context';
import {
  contentTypeMap,
  ContentTypes,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';

import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  formatVariableValByType,
  valueTypeFormat
} from '@fastgpt/global/core/workflow/runtime/utils';
import { getReferenceVariableValue } from '@fastgpt/global/common/workflow/runtime';
import json5 from 'json5';
import { JSONPath } from 'jsonpath-plus';
import { getSecretValue } from '../../../../common/secret/utils';
import type { StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { formatHttpError, getNodeErrResponse } from '../utils';
import { isInternalAddress, PRIVATE_URL_TEXT } from '../../../../common/system/utils';
import { getServiceRequestMaxContentLength } from '../../../../common/system/constants';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import { axios, type SafeAxiosRequestConfig } from '../../../../common/api/axios';
import { replaceEditorVariable } from '../utils/replaceEditorVariable';
import { checkStrOversize, logOversizeString } from '../../../../common/string/replaceVariable';
import { getWorkflowAppId } from '../utils/source';
import { getErrText, isUserConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { getSafeHttpErrorLog } from '../../../../common/api/httpError';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.TOOLS);

/**
 * 仅工作流 HTTP 节点允许按系统配置跳过 HTTPS 证书校验。
 * App 与 Pro 均直接读取实例快照，避免各宿主的旧 systemEnv 桥接遗漏或覆盖新值。
 * 该配置不下沉到通用 axios,避免影响模型请求、HTTP 工具集等其它出站链路。
 */
export const getWorkflowHttpNodeHttpsAgentConfig = (
  url: string
): Pick<SafeAxiosRequestConfig, '__safeAxios'> => {
  const ignoreHttpsCertificate =
    getSystemInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate;

  if (!ignoreHttpsCertificate) {
    return {};
  }

  try {
    if (new URL(url).protocol !== 'https:') {
      return {};
    }
  } catch {
    return {};
  }

  return {
    __safeAxios: {
      rejectUnauthorized: false
    }
  };
};

type PropsArrType = {
  key: string;
  type: string;
  value: string;
};
type HttpRequestProps = ModuleDispatchProps<{
  [NodeInputKeyEnum.abandon_httpUrl]: string;
  [NodeInputKeyEnum.headerSecret]?: StoreSecretValueType;
  [NodeInputKeyEnum.httpMethod]: string;
  [NodeInputKeyEnum.httpReqUrl]: string;
  [NodeInputKeyEnum.httpHeaders]?: PropsArrType[];
  [NodeInputKeyEnum.httpParams]?: PropsArrType[];
  [NodeInputKeyEnum.httpJsonBody]?: string;
  [NodeInputKeyEnum.httpFormBody]?: PropsArrType[];
  [NodeInputKeyEnum.httpContentType]: ContentTypes;
  [NodeInputKeyEnum.addInputParam]: Record<string, any>;
  [NodeInputKeyEnum.httpTimeout]?: number;
  [key: string]: any;
}>;
type HttpResponse = DispatchNodeResultType<
  {
    [key: string]: any;
  },
  {
    [NodeOutputKeyEnum.errorText]: string; //未使用，仅作类型。
    [NodeOutputKeyEnum.error]: string; // 适配字段
    [NodeOutputKeyEnum.httpRawError]?: Omit<ReturnType<typeof formatHttpError>, 'rawText'>;
  }
>;

const UNDEFINED_SIGN = 'UNDEFINED_SIGN';

const resolveHttp468Variables = ({
  runningAppInfo,
  chatId,
  responseChatItemId,
  histories,
  runtimeNodesMap,
  variableState,
  params
}: {
  runningAppInfo: HttpRequestProps['runningAppInfo'];
  chatId: string;
  responseChatItemId?: string;
  histories: HttpRequestProps['histories'];
  runtimeNodesMap: Map<string, RuntimeNodeItemType>;
  variableState: { toRuntimeRecord: () => Record<string, unknown> };
  params: Record<string, any>;
}) => {
  const {
    system_httpReqUrl: httpReqUrl = '',
    system_httpHeader: httpHeader = [],
    system_httpParams: httpParams = [],
    system_httpJsonBody: httpJsonBody = '',
    system_httpFormBody: httpFormBody = [],
    ...body
  } = params;
  const appId = getWorkflowAppId(runningAppInfo);
  const httpMethod = params.system_httpMethod || 'POST';
  const httpContentType = params.system_httpContentType || ContentTypes.json;
  const headerSecret = params.system_header_secret;

  const systemVariables = {
    ...(appId ? { appId } : {}),
    chatId,
    responseChatItemId,
    histories: histories?.slice(-10) || []
  };
  const concatVariables = {
    ...variableState.toRuntimeRecord(),
    ...body,
    ...systemVariables
  };
  const allVariables: Record<string, any> = {
    ...concatVariables,
    [NodeInputKeyEnum.addInputParam]: concatVariables
  };

  const replaceStringVariables = (text: string) =>
    replaceEditorVariable({
      text,
      nodesMap: runtimeNodesMap,
      variables: allVariables
    });

  const formatHttpProps = (items: PropsArrType[]) =>
    items.reduce<PropsArrType[]>((acc, item) => {
      const key = replaceStringVariables(item.key);
      if (!key) return acc;
      acc.push({
        key,
        type: item.type,
        value: replaceStringVariables(item.value)
      });
      return acc;
    }, []);

  const resolvedUrl = typeof httpReqUrl === 'string' ? replaceStringVariables(httpReqUrl) : '';
  const resolvedHeaders = (() => {
    try {
      if (!Array.isArray(httpHeader)) {
        throw new TypeError('httpHeader must be an array');
      }
      return formatHttpProps(httpHeader);
    } catch (error) {
      throw new UserConfigError('Header 为非法 JSON 格式', undefined, { cause: error });
    }
  })();
  const resolvedParams = Array.isArray(httpParams) ? formatHttpProps(httpParams) : [];
  const resolvedFormBody = Array.isArray(httpFormBody) ? formatHttpProps(httpFormBody) : [];
  const resolvedSecretHeaders = getSecretValue({
    storeSecret: headerSecret,
    resolveReference: (value) =>
      getReferenceVariableValue({
        value,
        nodesMap: runtimeNodesMap,
        variables: allVariables,
        isReferenceVal: true
      })
  });
  const resolvedRawBody = (() => {
    if (
      httpContentType === ContentTypes.none ||
      !httpJsonBody ||
      typeof httpJsonBody !== 'string'
    ) {
      return '';
    }
    if (httpContentType === ContentTypes.json) {
      return replaceJsonBodyString(
        { text: httpJsonBody },
        {
          allVariables,
          runtimeNodesMap
        }
      );
    }
    return replaceStringVariables(httpJsonBody).replaceAll(UNDEFINED_SIGN, 'null');
  })();

  return {
    httpMethod,
    httpContentType,
    httpHeader,
    httpParams,
    httpJsonBody,
    httpFormBody,
    headerSecret,
    allVariables,
    replaceStringVariables,
    formatHttpProps,
    resolvedUrl,
    resolvedHeaders,
    resolvedParams,
    resolvedFormBody,
    resolvedSecretHeaders,
    resolvedRawBody
  };
};

const preResolvedHttp468Variables = new WeakMap<
  Record<string, any>,
  ReturnType<typeof resolveHttp468Variables>
>();

/**
 * 与 `dispatchHttp468Request` 100% 同源的变量引用展开：
 * 供阶段二 `WorkflowQueue` 计算 `httpRequest468` 的 `inputDigest` 前展开模板变量
 * （JSON Body / Params / Headers / Form / Secret 引用），并缓存本次解析结果供紧随其后的实际发送直接复用。
 */
export const resolveHttp468DigestParams = (input: {
  runningAppInfo: HttpRequestProps['runningAppInfo'];
  chatId: string;
  responseChatItemId?: string;
  histories: HttpRequestProps['histories'];
  runtimeNodesMap: Map<string, RuntimeNodeItemType>;
  variableState: { toRuntimeRecord: () => Record<string, unknown> };
  params: Record<string, any>;
}): Record<string, unknown> => {
  const resolved = resolveHttp468Variables(input);
  preResolvedHttp468Variables.set(input.params, resolved);
  let parsedBody: unknown = resolved.resolvedRawBody;
  if (resolved.httpContentType === ContentTypes.json && resolved.resolvedRawBody) {
    try {
      parsedBody = json5.parse(resolved.resolvedRawBody);
    } catch {
      parsedBody = resolved.resolvedRawBody;
    }
  }
  return {
    ...input.params,
    [NodeInputKeyEnum.httpMethod]: resolved.httpMethod,
    [NodeInputKeyEnum.httpContentType]: resolved.httpContentType,
    [NodeInputKeyEnum.httpReqUrl]: resolved.resolvedUrl,
    [NodeInputKeyEnum.httpHeaders]: resolved.resolvedHeaders,
    [NodeInputKeyEnum.httpParams]: resolved.resolvedParams,
    [NodeInputKeyEnum.httpFormBody]: resolved.resolvedFormBody,
    [NodeInputKeyEnum.httpJsonBody]: parsedBody,
    [NodeInputKeyEnum.headerSecret]: resolved.resolvedSecretHeaders
  };
};

/**
 * 执行用户配置的 HTTP 请求，配置校验和请求失败使用 UserConfigError 降低系统观测噪声。
 * 错误分支保留原有 HTTP 摘要和响应体；成功响应的内部处理异常仍按系统故障上报。
 */
export const dispatchHttp468Request = async (props: HttpRequestProps): Promise<HttpResponse> => {
  const {
    runningAppInfo,
    chatId,
    responseChatItemId,
    node,
    runtimeNodesMap,
    histories,
    params: {
      system_httpReqUrl: httpReqUrl,
      system_httpJsonBody: httpJsonBody = '',
      system_httpFormBody: httpFormBody = []
    }
  } = props;
  const workflowContext = getWorkflowContext();
  const { variableContext: variableState } = workflowContext;
  const httpMethod = props.params.system_httpMethod || 'POST';
  const httpContentType = props.params.system_httpContentType || ContentTypes.json;
  const httpTimeout = props.params.system_httpTimeout || 60;
  let requestUrl = httpReqUrl;

  if (!requestUrl) {
    return Promise.reject(new UserConfigError('Http url is empty'));
  }

  const cachedResolved = preResolvedHttp468Variables.get(props.params);
  if (cachedResolved) {
    preResolvedHttp468Variables.delete(props.params);
  }
  const {
    resolvedUrl,
    resolvedHeaders,
    resolvedParams,
    resolvedFormBody,
    resolvedSecretHeaders: sensitiveHeaders,
    resolvedRawBody
  } = cachedResolved ??
  resolveHttp468Variables({
    runningAppInfo,
    chatId,
    responseChatItemId,
    histories,
    runtimeNodesMap,
    variableState,
    params: props.params
  });

  requestUrl = resolvedUrl;

  const publicHeaders = await (async () => {
    try {
      const contentType = contentTypeMap[httpContentType];
      const requestHeaders = contentType
        ? [{ key: 'Content-Type', value: contentType, type: 'string' }, ...resolvedHeaders]
        : resolvedHeaders;

      return requestHeaders.reduce((acc: Record<string, string>, item) => {
        const { key, value } = item;
        acc[key] = valueTypeFormat({ value, valueType: WorkflowIOValueTypeEnum.string });
        return acc;
      }, {});
    } catch (error) {
      return Promise.reject(
        new UserConfigError('Header 为非法 JSON 格式', undefined, { cause: error })
      );
    }
  })();

  const params = resolvedParams.reduce((acc: Record<string, string>, item) => {
    const { key, value } = item;
    acc[key] = valueTypeFormat({ value, valueType: WorkflowIOValueTypeEnum.string });
    return acc;
  }, {});

  const requestBody = await (() => {
    if (httpContentType === ContentTypes.none) return {};
    try {
      if (httpContentType === ContentTypes.formData) {
        if (!Array.isArray(httpFormBody)) return {};
        const formData = new FormData();
        for (const { key, value } of resolvedFormBody) {
          formData.append(key, value);
        }
        return formData;
      }
      if (httpContentType === ContentTypes.xWwwFormUrlencoded) {
        if (!Array.isArray(httpFormBody)) return {};
        const urlSearchParams = new URLSearchParams();
        for (const { key, value } of resolvedFormBody) {
          urlSearchParams.append(key, value);
        }
        return urlSearchParams;
      }
      if (!httpJsonBody) return {};
      if (httpContentType === ContentTypes.json) {
        return json5.parse(resolvedRawBody);
      }

      // Raw text, xml
      return resolvedRawBody;
    } catch (error) {
      return Promise.reject(
        new UserConfigError(`Invalid JSON body: ${httpJsonBody}`, undefined, { cause: error })
      );
    }
  })();

  // Just show
  const formattedRequestBody: Record<string, any> = (() => {
    if (requestBody instanceof FormData || requestBody instanceof URLSearchParams) {
      return Object.fromEntries(requestBody);
    } else if (typeof requestBody === 'string') {
      try {
        return json5.parse(requestBody);
      } catch {
        return { content: requestBody };
      }
    } else if (typeof requestBody === 'object' && requestBody !== null) {
      return requestBody;
    }
    return {};
  })();

  try {
    if (isWorkflowStopping(workflowContext)) {
      return {};
    }
    // 只转换请求边界的失败，避免将后续输出处理中的内部异常一起降级。
    const { formatResponse, rawResponse } = await fetchData({
      method: httpMethod,
      url: requestUrl,
      headers: { ...sensitiveHeaders, ...publicHeaders },
      body: requestBody,
      params,
      timeout: httpTimeout,
      signal: workflowContext.stopSignal
    }).catch((error: unknown) => {
      throw new UserConfigError(getErrText(error), undefined, { cause: error });
    });
    if (isWorkflowStopping(workflowContext)) {
      return {};
    }

    // format output value type
    const results: Record<string, any> = {};
    node.outputs
      .filter(
        (item) =>
          item.id !== NodeOutputKeyEnum.error &&
          item.id !== NodeOutputKeyEnum.httpRawError &&
          item.id !== NodeOutputKeyEnum.httpRawResponse &&
          item.id !== NodeOutputKeyEnum.addOutputParam
      )
      .forEach((item) => {
        const key = item.key.startsWith('$') ? item.key : `$.${item.key}`;
        results[item.key] = (() => {
          const result = JSONPath({ path: key, json: formatResponse });

          // 如果结果为空,返回 undefined
          if (!result || result.length === 0) {
            return undefined;
          }

          // 以下情况返回数组:
          // 1. 使用通配符 *
          // 2. 使用数组切片 [start:end]
          // 3. 使用过滤表达式 [?(...)]
          // 4. 使用递归下降 ..
          // 5. 使用多个结果运算符 ,
          const needArrayResult = /[*]|[\[][:?]|\.\.|\,/.test(key);

          return needArrayResult ? result : result[0];
        })();
      });

    return {
      data: {
        [NodeOutputKeyEnum.httpRawResponse]: rawResponse,
        ...results
      },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        totalPoints: 0,
        params: Object.keys(params).length > 0 ? params : undefined,
        body: Object.keys(formattedRequestBody).length > 0 ? formattedRequestBody : undefined,
        headers: Object.keys(publicHeaders).length > 0 ? publicHeaders : undefined,
        httpResult: rawResponse
      },
      [DispatchNodeResponseKeyEnum.toolResponse]:
        Object.keys(results).length > 0 ? results : rawResponse
    };
  } catch (error) {
    if (isWorkflowStopping(workflowContext)) {
      return {};
    }
    // 分类包装不改变 HTTP 输出字段，摘要仍从原始异常提取状态码、响应体等信息。
    const httpError =
      error instanceof UserConfigError && Object.hasOwn(error, 'cause') ? error.cause : error;
    const logProperties = {
      ...getSafeHttpErrorLog(httpError),
      ignoreHttpsCertificate:
        getSystemInstanceConfig().security.workflowHttpNode.ignoreHttpsCertificate
    };
    // 安全摘要不再携带 error，显式保留 logger 对用户配置错误的降噪与禁止导出策略。
    if (isUserConfigError(error)) {
      logger.info('HTTP tool request failed', { ...logProperties, otel: false });
    } else {
      logger.warn('HTTP tool request failed', logProperties);
    }

    const { rawText, ...errObj } = formatHttpError(httpError);
    return getNodeErrResponse({
      error,
      errorText: rawText,
      customErr: {
        [NodeOutputKeyEnum.error]: rawText,
        [NodeOutputKeyEnum.httpRawError]: errObj
      },
      responseData: {
        params: Object.keys(params).length > 0 ? params : undefined,
        body: Object.keys(formattedRequestBody).length > 0 ? formattedRequestBody : undefined,
        headers: Object.keys(publicHeaders).length > 0 ? publicHeaders : undefined,
        httpErrorResult: errObj
      }
    });
  }
};

/* Replace the JSON string to reduce parsing errors
  1. Replace undefined values with null
  2. Replace newline strings
*/
export const replaceJsonBodyString = (
  { text, depth = 0 }: { text: string; depth?: number },
  props: {
    allVariables: Record<string, any>;
    runtimeNodesMap: Map<string, RuntimeNodeItemType>;
  }
) => {
  const { allVariables, runtimeNodesMap } = props;

  const MAX_REPLACEMENT_DEPTH = 10;

  // Prevent infinite recursion
  if (depth > MAX_REPLACEMENT_DEPTH) {
    return text;
  }
  if (checkStrOversize(text)) {
    logOversizeString({
      source: 'replaceJsonBodyString',
      reason: depth === 0 ? 'input' : 'recursive_input',
      length: text.length
    });
    return text;
  }

  /**
   * 为 replace callback 的递增 offset 做惰性引号状态扫描。
   * 旧实现每个变量都 substring + match 重新计算一次，变量多且 body 大时会放大 CPU。
   */
  const createQuoteChecker = (source: string) => {
    let cursor = 0;
    let inQuotes = false;
    let escaped = false;

    return (offset: number) => {
      while (cursor < offset) {
        const char = source[cursor];
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inQuotes = !inQuotes;
        }
        cursor++;
      }
      return inQuotes;
    };
  };

  const valToStr = (val: any, isQuoted = false) => {
    if (val === undefined || val === null) {
      if (isQuoted) return '';
      return 'null';
    }

    if (typeof val === 'object') {
      const jsonStr = JSON.stringify(val);
      if (isQuoted) {
        // Only escape quotes for JSON strings inside quotes (backslashes are already properly escaped by JSON.stringify)
        return jsonStr.replace(/"/g, '\\"');
      }
      return jsonStr;
    }

    if (typeof val === 'string') {
      if (isQuoted) {
        const jsonStr = JSON.stringify(val);
        return jsonStr.slice(1, -1); // 移除首尾的双引号
      }
      try {
        JSON.parse(val);
        return val;
      } catch {
        const str = JSON.stringify(val);
        return str.startsWith('"') && str.endsWith('"') ? str.slice(1, -1) : str;
      }
    }

    return String(val);
  };

  // Check for circular references in variable values
  const hasCircularReference = (value: any, targetKey: string): boolean => {
    if (typeof value !== 'string') return false;

    // Check if the value contains the target variable pattern (direct self-reference)
    const selfRefPattern = new RegExp(
      `\\{\\{${targetKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\}\\}`,
      'g'
    );
    return selfRefPattern.test(value);
  };

  let result = text;
  let currentDepth = depth;

  const regex1 = /\{\{\$([^.]+)\.([^$]+)\$\}\}/g;
  const regex2 = /{{([^}]+)}}/g;

  while (currentDepth <= MAX_REPLACEMENT_DEPTH && result.includes('{{')) {
    let hasReplacements = false;

    // 1. Replace {{$nodeId.id$}} variables
    const nodeReplacementCache = new Map<string, string | undefined>();
    const isNodeVariableInQuotes = createQuoteChecker(result);

    result = result.replace(
      regex1,
      (fullMatch: string, nodeId: string, id: string, offset: number) => {
        const variableKey = `${nodeId}.${id}`;

        if (nodeReplacementCache.has(variableKey)) {
          const cachedReplacement = nodeReplacementCache.get(variableKey);
          return cachedReplacement === undefined ? fullMatch : cachedReplacement;
        }

        // 检查变量是否在引号内
        const isInQuotes = isNodeVariableInQuotes(offset);

        const variableVal = (() => {
          if (nodeId === VARIABLE_NODE_ID) {
            return allVariables[id];
          }
          // Find upstream node input/output
          const node = runtimeNodesMap.get(nodeId);
          if (!node) return;

          const output = node.outputs.find((output) => output.id === id);
          if (output) return formatVariableValByType(output.value, output.valueType);

          const input = node.inputs.find((input) => input.key === id);
          if (input) {
            return getReferenceVariableValue({
              value: input.value,
              nodesMap: runtimeNodesMap,
              variables: allVariables
            });
          }
        })();

        // Check for direct circular reference
        if (hasCircularReference(String(variableVal), variableKey)) {
          nodeReplacementCache.set(variableKey, undefined);
          return fullMatch;
        }

        const formatVal = valToStr(variableVal, isInQuotes);
        nodeReplacementCache.set(variableKey, formatVal);
        if (formatVal !== fullMatch) {
          hasReplacements = true;
        }
        return formatVal;
      }
    );

    // 2. Replace {{key}} variables
    const variableReplacementCache = new Map<string, string | undefined>();
    const isVariableInQuotes = createQuoteChecker(result);

    result = result.replace(regex2, (fullMatch: string, key: string, offset: number) => {
      if (variableReplacementCache.has(key)) {
        const cachedReplacement = variableReplacementCache.get(key);
        return cachedReplacement === undefined ? fullMatch : cachedReplacement;
      }

      const variableVal = allVariables[key];

      // Check for direct circular reference
      if (hasCircularReference(variableVal, key)) {
        variableReplacementCache.set(key, undefined);
        return fullMatch;
      }

      // 检查变量是否在引号内
      const isInQuotes = isVariableInQuotes(offset);
      const formatVal = valToStr(variableVal, isInQuotes);

      variableReplacementCache.set(key, formatVal);
      if (formatVal !== fullMatch) {
        hasReplacements = true;
      }
      return formatVal;
    });

    if (checkStrOversize(result)) {
      logOversizeString({
        source: 'replaceJsonBodyString',
        reason: 'replacement_result',
        length: result.length
      });
      return result;
    }

    if (!hasReplacements) break;
    currentDepth++;
  }

  return result.replace(/(".*?")\s*:\s*undefined\b/g, '$1:null');
};

async function fetchData({
  method,
  url,
  headers,
  body,
  params,
  timeout,
  signal
}: {
  method: string;
  url: string;
  headers: Record<string, any>;
  body: Record<string, any> | string;
  params: Record<string, any>;
  timeout: number;
  signal?: AbortSignal;
}) {
  if (await isInternalAddress(url)) {
    return Promise.reject(PRIVATE_URL_TEXT);
  }

  // 都认为是用户的请求，强制 SSRF 检查
  const { data: response } = await axios({
    method,
    maxContentLength: getServiceRequestMaxContentLength(),
    url,
    headers: {
      ...headers
    },
    timeout: timeout * 1000,
    params: params,
    data: ['POST', 'PUT', 'PATCH'].includes(method) ? body : undefined,
    signal,
    ...getWorkflowHttpNodeHttpsAgentConfig(url)
  });

  return {
    formatResponse: typeof response === 'object' ? response : {},
    rawResponse: response
  };
}
