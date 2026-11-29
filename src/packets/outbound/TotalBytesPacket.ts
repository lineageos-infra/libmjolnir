import { SessionRequest, SessionSetupPacket } from './SessionSetupPacket'

export class TotalBytesPacket extends SessionSetupPacket {
  fileTotalSize: number

  constructor(filePartSize: number) {
    super(SessionRequest.TotalBytes)
    this.fileTotalSize = filePartSize
  }

  pack() {
    super.pack()
    // Odin uses base 0xffffffff rather than a conventional 64-bit split.
    this.packInteger(SessionSetupPacket.dataSize, this.fileTotalSize % 0xffffffff)
    this.packInteger(SessionSetupPacket.dataSize + 4, Math.floor(this.fileTotalSize / 0xffffffff))
  }
}
