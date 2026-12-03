/**
 * 领域错误类型：控制台与工具层据此映射成 4xx / 中文提示。
 * @module dsh-account-hub/errors
 */

export class ValidationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ValidationError'
    this.code = 'invalid_input'
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message)
    this.name = 'NotFoundError'
    this.code = 'not_found'
  }
}

/** 策略拒绝：例如模型工具试图在没有授权时读取明文密码。 */
export class RevealDeniedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RevealDeniedError'
    this.code = 'reveal_denied'
  }
}

/** 需要用户显式确认的危险操作（导入、导出、批量删除）。 */
export class ConfirmationRequiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfirmationRequiredError'
    this.code = 'confirm_required'
  }
}

export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
