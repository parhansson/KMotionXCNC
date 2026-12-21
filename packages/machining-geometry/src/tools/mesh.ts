/** Triangle positions are sufficient to extract a revolved profile. */
export interface ProfileMesh {
  positions: Float32Array;
  indices?: Uint32Array;
  normals?: Float32Array;
  /** Optional source face per triangle, preserved by rigid transforms and scaling. */
  faceIds?: Uint32Array;
}

/** Normalization rotates the supplied normals along with the vertices. */
export interface ToolMesh extends ProfileMesh {
  normals: Float32Array;
}
