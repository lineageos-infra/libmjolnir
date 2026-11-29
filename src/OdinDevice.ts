import { EntryBinaryType, PitData } from './libpit'
import { consoleLogger, Logger, LogLevel } from './logger'
import { EndSessionResponse } from './packets/inbound/EndSessionResponse'
import { FileTransferResponse } from './packets/inbound/FileTransferResponse'
import { InboundPacket } from './packets/inbound/InboundPacket'
import { PitFileResponse } from './packets/inbound/PitFileResponse'
import { ReceiveFilePartPacket } from './packets/inbound/ReceiveFilePartPacket'
import { SendFilePartResponse } from './packets/inbound/SendFilePartResponse'
import { SessionSetupResponse } from './packets/inbound/SessionSetupResponse'
import { BeginSessionPacket } from './packets/outbound/BeginSessionPacket'
import { DeviceTypePacket } from './packets/outbound/DeviceTypePacket'
import { DumpPartPitFilePacket } from './packets/outbound/DumpPartPitFilePacket'
import { EndModemFileTransferPacket } from './packets/outbound/EndModemFileTransferPacket'
import { EndPhoneFileTransferPacket } from './packets/outbound/EndPhoneFileTransferPacket'
import { EndPitFileTransferPacket } from './packets/outbound/EndPitFileTransferPacket'
import { EndSessionPacket, EndSessionRequest } from './packets/outbound/EndSessionPacket'
import { EraseUserdataPacket } from './packets/outbound/EraseUserdataPacket'
import { FilePartSizePacket } from './packets/outbound/FilePartSizePacket'
import { FileTransferPacket, FileTransferRequest } from './packets/outbound/FileTransferPacket'
import { FlashPartFileTransferPacket } from './packets/outbound/FlashPartFileTransferPacket'
import { FlashPartPitFilePacket } from './packets/outbound/FlashPartPitFilePacket'
import { EmptySendKind, OutboundPacket } from './packets/outbound/OutboundPacket'
import { PitFilePacket, PitFileRequest } from './packets/outbound/PitFilePacket'
import { SendFilePartPacket } from './packets/outbound/SendFilePartPacket'
import { TotalBytesPacket } from './packets/outbound/TotalBytesPacket'
import { OdinTransport } from './transport/OdinTransport'
import { WebUsbTransport } from './transport/WebUsbTransport'
import { ByteArray } from './utils/ByteArray'
import { DvifInfo, parseDvif } from './utils/dvif'
import { timeoutPromise } from './utils/helpers'
import { decompressLz4Sequence, isLz4Frame, lz4Sequences, parseLz4FrameHeader } from './utils/lz4'

export type DeviceOptions = {
  /** whether to enable additional logging (basic logging is already enabled) */
  logging: boolean
  /** Query optional device information before the Odin handshake (3-second limit). */
  probeDvif?: boolean
  /** the number of milliseconds to time out after */
  timeout: number
  /** some OSes (like Ubuntu) have an issue with libusb that requires a reset call to be made on initialization (WebUSB only; ignored over Web Serial) */
  resetOnInit: boolean
  /** where to send log output; defaults to the console */
  logger?: Logger
}

export type FlashOptions = {
  /** Keep the current session open for another image or an explicit reboot. */
  keepSessionOpen?: boolean
}

const BEGIN_SESSION_DELAY = 100

// Short: no response is expected from a drain receive, so it just elapses.
const EMPTY_TRANSFER_TIMEOUT = 100

const DEFAULT_DEVICE_OPTIONS: DeviceOptions = {
  logging: false,
  probeDvif: true,
  timeout: 5000,
  resetOnInit: false
}

function isUsbDevice(value: OdinTransport | USBDevice): value is USBDevice {
  return 'transferIn' in value && typeof value.transferIn === 'function'
}

export class OdinDevice {
  transport: OdinTransport
  deviceOptions: DeviceOptions

  _devicePit?: PitData
  dvifInfo: DvifInfo | undefined

  /** The amount of time to wait for flash packets (per packet, in milliseconds) */
  _flashTimeout = 30_000
  _flashSequence = 240
  /** The maximum packet size for flash packets */
  _flashPacketSize = 131072

  _flashSessionStarted = false
  private _sessionEnded = false
  private _flashPacketSizeNegotiated = false
  _lz4Supported = false

  constructor(transport: OdinTransport | USBDevice, options?: Partial<DeviceOptions>) {
    this.transport = isUsbDevice(transport) ? new WebUsbTransport(transport) : transport
    this.deviceOptions = { ...DEFAULT_DEVICE_OPTIONS, ...options }
  }

  /** The underlying WebUSB device, when connected over WebUSB. */
  get usbDevice(): USBDevice | undefined {
    return this.transport instanceof WebUsbTransport ? this.transport.device : undefined
  }

  get lz4Supported() {
    return this._lz4Supported
  }

  private _log(level: LogLevel, ...data: unknown[]) {
    if (level === 'debug' && !this.deviceOptions.logging) return
    ;(this.deviceOptions.logger ?? consoleLogger)(level, ...data)
  }

  onDisconnect(callback: () => void) {
    this.transport.onDisconnect(() => {
      callback()
      this._flashSessionStarted = false
      this._sessionEnded = false
    })
  }

  /**
   * Open and claim the device, and perform the Odin handshake
   */
  async initialize() {
    try {
      await this.transport.connect(this.deviceOptions.timeout)
    } catch (errorMsg) {
      this._log('debug', errorMsg)
      throw new Error('Unable to open and claim device', { cause: errorMsg })
    }

    if (this.deviceOptions.probeDvif) await this.queryDvif()
    return this.handshake()
  }

  /** Probe optional DVIF data before entering Odin. A failed probe is non-fatal. */
  private async queryDvif() {
    const deadline = Date.now() + 3000
    const decoder = new TextDecoder()
    let raw = ''
    this.dvifInfo = undefined
    try {
      await timeoutPromise(
        this.transport.send(ByteArray.fromString('DVIF'), 3000),
        'DVIF send timed out',
        3000
      )
      while (raw.length < 65536) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        const receive =
          this.transport.receiveSome?.bind(this.transport) ??
          this.transport.receive.bind(this.transport)
        const data = await timeoutPromise(
          receive(Math.min(16384, 65536 - raw.length), remaining),
          'DVIF response timed out',
          remaining
        )
        raw += decoder.decode(data, { stream: true })
        this.dvifInfo = parseDvif(raw)
        if (this.dvifInfo?.complete) break
      }
    } catch (error) {
      this._log('debug', 'DVIF unavailable; continuing with Odin', error)
    } finally {
      // Close cancels pending WebUSB reads and clears serial buffers so a late
      // DVIF reply cannot consume or be mistaken for the LOKE handshake.
      await this.transport.close(this.deviceOptions.timeout)
      if (this.dvifInfo) await new Promise((resolve) => setTimeout(resolve, 150))
      await this.transport.connect(this.deviceOptions.timeout)
    }
  }

  /**
   * Perform the Odin handshake, required for any Odin operations
   */
  async handshake() {
    // Samsung are Norse mythology fans, I guess?
    const helloMsg = 'ODIN\0'
    const acknowledgeMsg = 'LOKE'

    if (this.deviceOptions.resetOnInit) {
      await this.transport.reset(this.deviceOptions.timeout)
    }

    await this.transport.send(ByteArray.fromString(helloMsg), this.deviceOptions.timeout)
    this._log('debug', `sent: ${helloMsg}`)

    const response = await this.transport.receive(acknowledgeMsg.length, this.deviceOptions.timeout)
    const stringResult = ByteArray.toString(response)

    this._log('debug', `received: ${stringResult}`)
    if (stringResult !== acknowledgeMsg) {
      throw new Error('handshake challenge mismatch')
    }
    this._flashSessionStarted = false
    this._sessionEnded = false
    this._flashPacketSizeNegotiated = false
  }

  async close() {
    await this.transport.close(this.deviceOptions.timeout)
  }

  async requestDeviceType() {
    await this.sendPacket(new DeviceTypePacket())
    await this.receivePacket(SessionSetupResponse)
  }

  /**
   * Begin a session on the device. This is a pre-requisite for many Odin operations
   */
  async beginSession(forceBegin = false) {
    // ensure a flash session has not already been started
    if (this._flashSessionStarted && !forceBegin) {
      return
    }

    await this.sendPacket(new BeginSessionPacket())

    const beginSessionResponse = await this.receivePacket(SessionSetupResponse)

    const ackWord = beginSessionResponse.result
    const protocol = ackWord >>> 16 || 1

    this._lz4Supported = protocol > 2 && (ackWord & 0x8000) !== 0
    this._flashPacketSize = 131072
    this._flashSequence = 240
    this._flashTimeout = 120_000

    await new Promise((resolve) => setTimeout(resolve, BEGIN_SESSION_DELAY))

    if (protocol >= 2) {
      await this.setFlashPacketSize(1048576, 30)
    }

    this._flashSessionStarted = true
    this._sessionEnded = false
  }

  /**
   * Tells the device to accept a specific packet size for flash operations.
   *
   * Note: This is not supported on all devices.
   */
  async setFlashPacketSize(packetSize: number, sequence: number) {
    await this.sendPacket(new FilePartSizePacket(packetSize))

    const filePartSizeResponse = await this.receivePacket(SessionSetupResponse)

    if (filePartSizeResponse.result !== 0) {
      throw new Error(
        `Unexpected file part size response!, Expected: 0, Received: ${filePartSizeResponse.result}`
      )
    }

    this._flashPacketSize = packetSize
    this._flashSequence = sequence
    this._flashPacketSizeNegotiated = true
  }

  /**
   * Tells the device the size of the payload you wish to send it
   */
  async setFlashTotalSize(totalSize: number) {
    await this.sendPacket(new TotalBytesPacket(totalSize))

    const fileTotalSizeResponse = await this.receivePacket(SessionSetupResponse)

    if (fileTotalSizeResponse.result !== 0) {
      throw new Error(
        `Unexpected file part size response!, Expected: 0, Received: ${fileTotalSizeResponse.result}`
      )
    }
  }

  /**
   * Ends the current flash session
   * @param reboot - whether to reboot the device
   */
  async endSession(reboot = false, forceEnd = false) {
    // ensure a flash session has been started
    if (!this._flashSessionStarted && !forceEnd) {
      return
    }
    // CLOSE_END leaves the bootloader ready for CLOSE_REBOOT. Starting another
    // session here can hang after a completed PIT read or flash.
    if (!this._sessionEnded) {
      if (reboot && !this._flashSessionStarted) {
        await this.sendPacket(new BeginSessionPacket(), EmptySendKind.None)
        await this.receivePacket(SessionSetupResponse)
        await new Promise((resolve) => setTimeout(resolve, BEGIN_SESSION_DELAY))
      }
      await this.sendPacket(
        new EndSessionPacket(EndSessionRequest.EndSession),
        reboot && !this._flashPacketSizeNegotiated ? EmptySendKind.None : undefined
      )
      await this.receivePacket(EndSessionResponse)
      this._flashSessionStarted = false
      this._sessionEnded = true
    }

    if (reboot) {
      await this.sendPacket(
        new EndSessionPacket(EndSessionRequest.RebootDevice),
        // Negotiated bulk transfers need a ZLP to terminate a short command.
        this._flashPacketSizeNegotiated ? EmptySendKind.After : EmptySendKind.None,
        500
      )
      // Some bootloaders disconnect immediately instead of acknowledging reboot.
      await this.receivePacket(EndSessionResponse, 500).catch((error: unknown) => {
        this._log('debug', 'No reboot acknowledgement before device disconnect/timeout', error)
      })
    }
  }

  /**
   * Reboots the device, ending the current flash session if one is in progress
   */
  async reboot() {
    await this.endSession(true, true)
  }

  /**
   * Returns the device's partion table in Samsung's "PIT" format
   */
  async getPitData(): Promise<PitData> {
    await this.sendPacket(new PitFilePacket(PitFileRequest.Dump))

    const dumpResponse = await this.receivePacket(PitFileResponse)

    const fileSize = dumpResponse.fileSize

    const transferCount = Math.ceil(fileSize / ReceiveFilePartPacket.dataSize)

    const buffer = new ArrayBuffer(fileSize)
    const fileData = new Uint8Array(buffer)
    let offset = 0

    for (let i = 0; i < transferCount; i++) {
      this._log('debug', `getPitData: sending partial packet ${i + 1} of ${transferCount}`)
      await this.sendPacket(new DumpPartPitFilePacket(i))

      // The final part is short; request its exact length so stream transports
      // know when to stop reading.
      const expectedSize = Math.min(ReceiveFilePartPacket.dataSize, fileSize - offset)
      const receivePitPartResponse = await this.receivePacket(
        ReceiveFilePartPacket,
        undefined,
        expectedSize
      )

      // Copy all of the packet data into the buffer.
      fileData.set(receivePitPartResponse.data, offset)
      offset += receivePitPartResponse.receivedSize
    }

    await this._emptyReceive()

    try {
      await this.sendPacket(new PitFilePacket(PitFileRequest.EndTransfer))
      await this.receivePacket(PitFileResponse)
    } catch {
      this._log(
        'info',
        'getPitData: failed to fully end PIT transfer session, continuing anyways...'
      )
    }

    const pitData = new PitData()
    pitData.unpack(fileData)

    this._devicePit = pitData
    return pitData
  }

  /**
   * Flash (upload) a PIT partition table to the device, repartitioning it.
   * @param pit - a PitData instance, or raw .pit file bytes
   */
  async flashPit(pit: PitData | Blob, options: FlashOptions = {}) {
    await this.beginSession()

    let pitBytes: Uint8Array
    if (pit instanceof PitData) {
      pitBytes = new Uint8Array(pit.getDataSize())
      pit.pack(pitBytes)
    } else {
      pitBytes = new Uint8Array(await pit.arrayBuffer())
    }
    const fileSize = pitBytes.byteLength

    let succeeded = false
    try {
      await this.sendPacket(new PitFilePacket(PitFileRequest.Flash))
      await this.receivePacket(PitFileResponse)

      await this.sendPacket(new FlashPartPitFilePacket(fileSize))
      await this.receivePacket(PitFileResponse)

      await this.sendPacket(new SendFilePartPacket(pitBytes, fileSize))
      const sendFilePartResponse = await this.transport.receive(8, this.deviceOptions.timeout)

      // The device may respond with either a PitFileResponse or a SendFilePartResponse.
      // If it responds with neither, the PIT flash has failed.
      if (
        (
          await Promise.all(
            [PitFileResponse, SendFilePartResponse].map(async (T) => {
              const packet = new T()
              packet.data = sendFilePartResponse
              packet.receivedSize = sendFilePartResponse.byteLength

              try {
                await packet.unpack()
                this._log('debug', 'received packet', packet)
                return true
              } catch {
                return false
              }
            })
          )
        ).every((result) => !result)
      ) {
        throw new Error('flashPit: failed to parse response data')
      }

      await this.sendPacket(new EndPitFileTransferPacket(fileSize))
      await this.receivePacket(PitFileResponse)
      succeeded = true
    } finally {
      // the device PIT is now stale (or half-written on error); drop the cache
      // and tear down the session so a retry starts clean. A teardown failure
      // must not mask a mid-flash error.
      delete this._devicePit
      if (!succeeded || !options.keepSessionOpen) {
        await (succeeded ? this.endSession() : this.endSession().catch(() => {}))
      }
    }
  }

  /**
   * Flash a file to the specified partition
   * @param {string} partitionName - the name of the partition to be flashed
   * @param {Blob} fileData - the data to flash to the partition
   */
  async flashPartition(partitionName: string, fileData: Blob, options: FlashOptions = {}) {
    await this.beginSession()

    if (!this._devicePit) {
      await this.getPitData()
    }

    const entry = this._devicePit?.findEntryByName(partitionName)

    if (!entry) {
      throw new Error(`flashPartition: device PIT does not have a partition named ${partitionName}`)
    }

    const header = new Uint8Array(await fileData.slice(0, 32).arrayBuffer())

    let succeeded = false
    try {
      if (isLz4Frame(header)) {
        const lz4Header = parseLz4FrameHeader(header)
        await this.setFlashTotalSize(lz4Header.contentSize)
        await this.sendLz4File(fileData, entry.binaryType, entry.deviceType, entry.identifier)
      } else {
        await this.setFlashTotalSize(fileData.size)
        await this.sendFile(fileData, entry.binaryType, entry.deviceType, entry.identifier)
      }
      succeeded = true
    } finally {
      // tear down the session even on a mid-flash error so a retry starts clean;
      // a teardown failure must not mask the original error
      if (!succeeded || !options.keepSessionOpen) {
        await (succeeded ? this.endSession() : this.endSession().catch(() => {}))
      }
    }
  }

  /**
   * Tells Odin to erase the device's userdata.
   */
  async eraseUserdata() {
    await this.sendPacket(new EraseUserdataPacket())
    await this.receivePacket(SessionSetupResponse)
  }

  /**
   * Flash a file to a device
   * @param fileData - a Blob containing the file's contents
   * @param binaryType - the partition's "binaryType" (AP or CP)
   * @param deviceType - the partition's "deviceType"
   * @param fileIdentifier - the partition ID you wish to flash to
   */
  async sendFile(
    fileData: Blob,
    binaryType: EntryBinaryType,
    deviceType: number,
    fileIdentifier: number
  ) {
    const fileSize = fileData.size
    const maxSequenceByteCount = this._flashSequence * this._flashPacketSize
    const sequenceCount = Math.ceil(fileSize / maxSequenceByteCount)

    for (let sequenceIndex = 0; sequenceIndex < sequenceCount; sequenceIndex++) {
      this._log('info', `sending sequence ${sequenceIndex + 1} of ${sequenceCount}`)

      const startOffset = sequenceIndex * maxSequenceByteCount
      const sequenceData = fileData.slice(
        startOffset,
        Math.min(startOffset + maxSequenceByteCount, fileSize)
      )
      const isLastSequence = sequenceIndex === sequenceCount - 1

      await this._sendFileSequence(
        sequenceData,
        sequenceData.size,
        binaryType,
        deviceType,
        fileIdentifier,
        isLastSequence,
        false
      )
    }
  }

  /**
   * Flash an LZ4-compressed file to a device. If the device does not support
   * LZ4, the file is decompressed on the host and flashed uncompressed.
   * @param fileData - a Blob containing the LZ4 frame's contents
   * @param binaryType - the partition's "binaryType" (AP or CP)
   * @param deviceType - the partition's "deviceType"
   * @param fileIdentifier - the partition ID you wish to flash to
   */
  async sendLz4File(
    fileData: Blob,
    binaryType: EntryBinaryType,
    deviceType: number,
    fileIdentifier: number
  ) {
    const header = new Uint8Array(await fileData.slice(0, 32).arrayBuffer())
    const lz4Header = parseLz4FrameHeader(header)
    const lz4 = this._lz4Supported && lz4Header.blockMaxSize === 1024 * 1024

    const sequences = await Array.fromAsync(
      lz4Sequences(fileData, lz4Header, this._flashSequence * this._flashPacketSize)
    )

    for (let sequenceIndex = 0; sequenceIndex < sequences.length; sequenceIndex++) {
      this._log('info', `sending sequence ${sequenceIndex + 1} of ${sequences.length}`)

      const { decompressedSize } = sequences[sequenceIndex]!
      let { data } = sequences[sequenceIndex]!
      const isLastSequence = sequenceIndex === sequences.length - 1

      if (!lz4) {
        data = new Blob([
          new Uint8Array(
            decompressLz4Sequence(new Uint8Array(await data.arrayBuffer()), lz4Header.blockMaxSize)
          )
        ])

        if (data.size !== decompressedSize) {
          throw new Error(
            `Expected decompressed sequence size: ${decompressedSize} Received: ${data.size}`
          )
        }
      }

      await this._sendFileSequence(
        data,
        decompressedSize,
        binaryType,
        deviceType,
        fileIdentifier,
        isLastSequence,
        lz4
      )
    }
  }

  async _sendFileSequence(
    sequenceData: Blob,
    endByteCount: number,
    binaryType: EntryBinaryType,
    deviceType: number,
    fileIdentifier: number,
    isLastSequence: boolean,
    lz4: boolean
  ) {
    await this.sendPacket(
      new FileTransferPacket(lz4 ? FileTransferRequest.Lz4Flash : FileTransferRequest.Flash)
    )
    await this.receivePacket(FileTransferResponse)

    await this.sendPacket(
      new FlashPartFileTransferPacket(
        lz4 ? sequenceData.size : Math.ceil(sequenceData.size / 131072) * 131072,
        lz4,
        lz4 ? endByteCount : 0
      ),
      undefined,
      this._flashTimeout
    )
    await this.receivePacket(FileTransferResponse, this._flashTimeout)

    const partCount = Math.ceil(sequenceData.size / this._flashPacketSize)

    for (let filePartIndex = 0; filePartIndex < partCount; filePartIndex++) {
      this._log('info', `sending part ${filePartIndex + 1} of ${partCount}`)

      const startOffset = filePartIndex * this._flashPacketSize
      const partData = new Uint8Array(
        await sequenceData.slice(startOffset, startOffset + this._flashPacketSize).arrayBuffer()
      )

      await this.sendPacket(
        new SendFilePartPacket(partData, this._flashPacketSize),
        EmptySendKind.None,
        this._flashTimeout
      )

      const sendFilePartResponse = await this.receivePacket(
        SendFilePartResponse,
        this._flashTimeout
      )
      const receivedPartIndex = sendFilePartResponse.partIndex

      if (receivedPartIndex !== filePartIndex) {
        throw new Error(`Expected file part index: ${filePartIndex} Received: ${receivedPartIndex}`)
      }
    }

    const endPacket =
      binaryType === EntryBinaryType.CommunicationProcessor
        ? new EndModemFileTransferPacket(endByteCount, binaryType, deviceType, isLastSequence, lz4)
        : new EndPhoneFileTransferPacket(
            endByteCount,
            binaryType,
            deviceType,
            fileIdentifier,
            isLastSequence,
            lz4
          )

    await this.sendPacket(endPacket, EmptySendKind.After, this._flashTimeout)
    await this.receivePacket(FileTransferResponse, this._flashTimeout)
  }

  async sendPacket(packet: OutboundPacket, emptySendKind?: EmptySendKind, timeout?: number) {
    packet.pack()

    this._log('debug', 'sending', packet)

    if (emptySendKind === undefined) {
      emptySendKind = EmptySendKind.After
    }

    if ((emptySendKind & EmptySendKind.Before) !== 0) {
      await this.transport.send(new Uint8Array(), EMPTY_TRANSFER_TIMEOUT).catch(() => {
        // It's ok if this fails.
      })
    }

    await this.transport.send(packet.data, timeout ?? this.deviceOptions.timeout)

    if ((emptySendKind & EmptySendKind.After) !== 0) {
      await this.transport.send(new Uint8Array(), EMPTY_TRANSFER_TIMEOUT).catch(() => {
        // It's ok if this fails.
      })
    }

    this._log('debug', 'sendPacket sent', packet)
  }

  async receivePacket<T extends InboundPacket>(
    Packet: { new (): T },
    timeout?: number,
    size?: number
  ): Promise<T> {
    const packet = new Packet()

    const data = await this.transport.receive(
      size ?? packet.size,
      timeout ?? this.deviceOptions.timeout
    )
    this._log('debug', 'received packet', packet)

    if (data.byteLength !== packet.size && !packet.sizeVariable) {
      throw new Error('incorrect size received')
    }
    packet.data = data
    packet.receivedSize = data.byteLength

    await packet.unpack()

    return packet
  }

  async _emptyReceive(timeout?: number) {
    // 1024 covers the largest inbound packet in case a real packet lands here.
    // The drain is best-effort and never rejects.
    await this.transport.emptyReceive(1024, timeout ?? EMPTY_TRANSFER_TIMEOUT)
  }
}
