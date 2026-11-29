import { requestDevice, requestSerialDevice } from './helpers'
import * as libpit from './libpit'
import { consoleLogger, Logger, LogLevel } from './logger'
import { DeviceOptions, FlashOptions, OdinDevice } from './OdinDevice'
import { OdinTransport, WebSerialTransport, WebUsbTransport } from './transport'

export {
  OdinDevice,
  libpit,
  type DeviceOptions,
  type FlashOptions,
  type OdinTransport,
  type Logger,
  type LogLevel,
  consoleLogger,
  WebUsbTransport,
  WebSerialTransport
}

export default {
  requestDevice,
  requestSerialDevice
}
