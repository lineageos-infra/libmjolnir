import { FileTransferPacket, FileTransferRequest } from './FileTransferPacket'

export class FlashPartFileTransferPacket extends FileTransferPacket {
  sequenceByteCount: number
  decompressedSize: number

  constructor(sequenceByteCount: number, lz4 = false, decompressedSize = 0) {
    super(lz4 ? FileTransferRequest.Lz4Part : FileTransferRequest.Part)
    this.sequenceByteCount = sequenceByteCount
    this.decompressedSize = decompressedSize
  }

  pack() {
    super.pack()
    this.packInteger(FileTransferPacket.dataSize, this.sequenceByteCount)
    this.packInteger(FileTransferPacket.dataSize + 4, this.decompressedSize)
  }
}
