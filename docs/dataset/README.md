# Read scientific and columnar datasets

Readers for dataset formats. Each one reads ranges from a byte source and does not need a filesystem.

A file footer or index can locate row groups, stripes, or other storage units without loading the whole file. A selected
column still needs the encoded pages that cover its requested rows. Decompression and interpretation can therefore cost
more than the returned array. Pass a source with provider-bound stability for remote range reads. The
[S3-backed 7z example](../archive/seven.md) shows how to obtain that same `ByteSource`. Pass the source to your dataset
opener and keep the source revision stable across metadata and data reads.

- [Preview Arrow columns without loading the dataset](arrow.md)
- [Preview BAM alignments without loading the whole file](bam.md)
- [Preview FITS image values](fits.md)
- [Read a raw GeoTIFF window](geotiff.md)
- [Read selected contiguous HDF5 values](hdf5.md)
- [Preview LAS 1.2 point clouds](las.md)
- [Inspect recorded messages without decoding their payloads](mcap.md)
- [Preview netCDF classic variables](netcdf.md)
- [Preview numeric ORC columns](orc.md)
- [Preview numeric columns in a Parquet file](parquet.md)
- [Preview a feature and its matching raw attribute row](shapefile.md)
- [Preview uncompressed Zarr v2 arrays](zarr.md)
