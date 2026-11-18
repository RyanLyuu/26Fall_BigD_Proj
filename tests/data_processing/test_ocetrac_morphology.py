"""Actual released Ocetrac morphology/area functions, no tracker mocks."""
from dataclasses import replace
import unittest

import numpy as np
from scipy import ndimage
import xarray as xr

from data_processing.common.time_axis import attach_time_support
from data_processing.tracking.morphology import clean_mask, filter_horizontal
from data_processing.tracking.ocetrac_tracking import TrackingConfig, track_anomalies


def inputs(binary, global_grid=False):
    t,z,y,x=binary.shape
    coords={'time':np.arange('2026-10-01',np.datetime64('2026-10-01')+np.timedelta64(t,'D'),dtype='datetime64[D]'),
            'depth':np.arange(z)*10.+1,'latitude':np.arange(y)*.25,
            'longitude':np.linspace(-180,180,x,endpoint=False) if global_grid else np.arange(x)*.25+100}
    mask=xr.DataArray(binary,dims=tuple(coords),coords=coords)
    ds=attach_time_support(xr.Dataset({'thetao':mask.astype(float)}),'daily')
    return mask,ds


class MorphologyTests(unittest.TestCase):
    def field(self):
        raw=np.zeros((2,2,40,40),dtype=bool)
        raw[:,:,10:30,10:30]=True
        raw[:,:,19,19]=False
        raw[:,:,3,3]=True
        return raw

    def test_upstream_close_open_fills_valid_hole_and_removes_speck(self):
        raw=self.field()
        original=raw.copy()
        result=clean_mask(raw,np.ones_like(raw),3,False)
        self.assertTrue(result[:,:,19,19].all())
        self.assertFalse(result[:,:,3,3].any())
        yy,xx=np.mgrid[-3:4,-3:4]
        disk=xx*xx+yy*yy<9
        expected=ndimage.binary_opening(ndimage.binary_closing(raw[0,0],disk),disk)
        np.testing.assert_array_equal(result[0,0],expected)
        np.testing.assert_array_equal(raw,original)

    def test_missing_holes_and_land_barrier_never_enter_events(self):
        raw=self.field()
        valid=np.ones_like(raw)
        valid[:,:,19,19]=False
        valid[:,:,:,20]=False
        raw&=valid
        mask,ds=inputs(raw)
        valid_da=xr.DataArray(valid,dims=mask.dims,coords=mask.coords)
        result=track_anomalies(mask,ds,TrackingConfig(morphology_radius=3,min_horizontal_cells=10),valid_mask=valid_da)
        self.assertFalse(np.any(result.labels[~valid]))
        self.assertFalse(result.labels[:,:,19,19].any())
        left=set(result.labels[:,:,:,:20].ravel())-{0}
        right=set(result.labels[:,:,:,21:].ravel())-{0}
        self.assertFalse(left&right)
        self.assertEqual(result.metadata['preprocessing']['invalid_voxels_in_events'],0)

    def test_vertical_four_voxels_do_not_satisfy_horizontal_area(self):
        raw=np.zeros((3,4,20,20),dtype=bool)
        raw[:,:,10,10]=True
        mask,ds=inputs(raw)
        result=track_anomalies(mask,ds,TrackingConfig(min_object_cells=4,min_horizontal_cells=4))
        self.assertFalse(result.labels.any())

    def test_area_rule_matches_upstream_per_depth_and_time(self):
        from ocetrac.DeepTrack.tracker import filter_area_2d_global_depth
        raw=np.zeros((3,2,40,40),dtype=bool)
        raw[:,:,2:4,2:4]=True
        raw[:,:,10:20,10:20]=True
        raw[1:,1,25:30,25:30]=True
        actual,thresholds=filter_horizontal(raw,10,.25,False)
        expected=filter_area_2d_global_depth(raw,min_quantile=.25,min_area_cells=10)
        np.testing.assert_array_equal(actual,expected)
        self.assertFalse(actual[:,:,2:4,2:4].any())
        self.assertEqual(len(thresholds),2)

    def test_only_global_longitude_is_periodic(self):
        raw=np.zeros((1,1,40,40),dtype=bool)
        raw[:,:,10:30,:6]=True
        raw[:,:,10:30,-6:]=True
        mask,ds=inputs(raw,True)
        cfg=TrackingConfig(morphology_radius=3,min_horizontal_cells=200)
        result=track_anomalies(mask,ds,cfg)
        self.assertTrue(result.labels.any())
        ids=np.unique(result.labels[result.labels>0])
        self.assertEqual(len(ids),1)
        regional,region_ds=inputs(raw)
        self.assertFalse(track_anomalies(regional,region_ds,cfg).labels.any())

    def test_preprocessing_is_identical_for_sparse_and_upstream_tracking(self):
        mask,ds=inputs(self.field())
        cfg=TrackingConfig(morphology_radius=3,min_horizontal_cells=100,horizontal_area_quantile=.25)
        upstream=track_anomalies(mask,ds,cfg)
        sparse=track_anomalies(mask,ds,replace(cfg,backend='sparse'))
        np.testing.assert_array_equal(upstream.labels,sparse.labels)
        self.assertEqual(upstream.links,sparse.links)
        self.assertTrue(sparse.metadata['morphological_filling'])
        self.assertGreater(sparse.metadata['preprocessing']['morphology_added_voxels'],0)
        self.assertGreater(sparse.metadata['preprocessing']['morphology_removed_voxels'],0)

    def test_invalid_parameters_and_misaligned_validity_rejected(self):
        mask,ds=inputs(self.field())
        for cfg in (TrackingConfig(morphology_radius=-1),TrackingConfig(min_horizontal_cells=0),TrackingConfig(horizontal_area_quantile=1.1)):
            with self.assertRaises(ValueError):track_anomalies(mask,ds,cfg)
        with self.assertRaises(ValueError):
            track_anomalies(mask,ds,valid_mask=mask.assign_coords(longitude=mask.longitude+1))


if __name__=='__main__':unittest.main()
