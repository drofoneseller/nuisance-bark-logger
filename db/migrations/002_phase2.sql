-- Phase 2: worker bookkeeping and episode fields the Revision 2 rules need.
ALTER TABLE detections ADD COLUMN chunk_file_id INTEGER REFERENCES files(id);   -- live detections: the chunk whose frames produced them
CREATE INDEX detections_chunk ON detections (chunk_file_id);
CREATE INDEX detections_episode ON detections (episode_id);
ALTER TABLE chunk_progress ADD COLUMN session_end_smp INTEGER;                  -- frame-grid position (16 kHz samples) at the end of this chunk
ALTER TABLE episodes ADD COLUMN device_id INTEGER REFERENCES devices(id);
ALTER TABLE episodes ADD COLUMN timing_source TEXT NOT NULL DEFAULT 'live';     -- live (approximate) | ring247 | mixed
ALTER TABLE episodes ADD COLUMN duration_ms INTEGER;
