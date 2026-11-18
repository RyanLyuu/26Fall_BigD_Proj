"""Small real NetCDF/real Ocetrac fixtures, no network or mocked algorithms."""
from copy import deepcopy
import gzip
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import xarray as xr

from data_processing.acquisition.cmems_sync import atomic_json, file_digest, load_config
from data_processing.pipeline.cache import build_cache, classify, compact_cells, finite_quantile, processed_classification, profile_id, public_json
from data_processing.pipeline.runner import load_pipeline, run_once
from data_processing.pipeline.validate import validate_frame
from data_processing.pipeline.map_values import intensity, reference_std
from data_processing.tracking.ocetrac_tracking import TrackingConfig, track_anomalies
from data_processing.common.time_axis import attach_time_support

ROOT = Path(__file__).resolve().parents[2]


class PipelineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cfg = load_config(ROOT/'config/data-sync.json')
        self.cfg.update(data_root=str(self.root/'raw'), bbox=[120,121,25,26], tile_size=[1,1], target_depths=[1,10])
        self.pipeline = load_pipeline(ROOT/'config/pipeline.json')
        self.pipeline.update(cache_root=str(self.root/'analysis-cache'), recent_min_samples_per_month=3,
                             historical_min_samples_per_month=3, minimum_object_cells=1, cache_reserve_gb=0,
                             morphology_radius=0, minimum_horizontal_cells=1, horizontal_area_quantile=0)
        self.manifest = {'schema':1, 'records':{}, 'last_success_at':None}
        self.profile = profile_id(self.cfg)
        for i in range(6):
            self.add(f'2026-10-{i+1:02d}', i, 'recent')

    def add(self, day, i, mode):
        raw = Path(self.cfg['data_root'])
        path = raw/self.profile/f'{mode}-{day}.nc'
        path.parent.mkdir(parents=True, exist_ok=True)
        shape = (1,2,3,3)
        values = {'thetao':25+i, 'o2':220-i*4, 'ph':8.1-i*.02}
        ds = xr.Dataset({v:(('time','depth','latitude','longitude'),np.full(shape,value,dtype='float32')) for v,value in values.items()},
                        coords={'time':[np.datetime64(day)],'depth':[1.,10.], 'latitude':[25.125,25.375,25.625], 'longitude':[120.125,120.375,120.625]})
        ds.to_netcdf(path,engine='h5netcdf')
        self.manifest['records'][f'{self.profile}/{mode}/{day}/y000-x000'] = {
            'path':str(path.relative_to(raw)), 'sha256':file_digest(path), 'period':day,
            'mode':mode, 'tile':[120,121,25,26]}
        atomic_json(raw/'manifest.json',self.manifest)

    def index(self):
        cache=Path(self.pipeline['cache_root'])
        latest=json.loads((cache/'public/latest.json').read_text())
        return json.loads((cache/'public'/latest['index']).read_text())

    def test_real_publication_tracking_and_incremental_reuse(self):
        result=build_cache(self.cfg,self.pipeline)
        self.assertEqual(result['status'],'complete')
        index=self.index()
        self.assertEqual(len(index['frames']),12)
        self.assertEqual(index['nativeResolution'],.25)
        self.assertEqual(index['gridStage'],'ocetrac_processed_events')
        self.assertEqual(index['mapValuesVersion'],1)
        cache=Path(self.pipeline['cache_root'])
        obj=cache/'objects'/index['objects'][0]
        catalog=json.loads((obj/'public/events.json').read_text())
        self.assertTrue(any(e['type']=='三要素复合事件' for e in catalog))
        detail=json.loads((obj/'public'/f'{catalog[0]["eventId"]}.json').read_text())
        self.assertEqual(len(detail['timeline']),6)
        self.assertIn('2026-10-06',detail['profiles'])
        self.assertEqual(detail['tracking']['engine'],'ocetrac')
        native=next((obj/'public').glob('*-native.json.gz'))
        self.assertIsInstance(json.loads(gzip.decompress(native.read_bytes()))['cells'],list)
        self.assertFalse(native.with_suffix('').exists())
        with xr.open_dataset(obj/'masks.nc') as masks:
            self.assertEqual(int(masks.classification[-1,0,0,0]),7)
            self.assertEqual(int(masks.raw_classification[-1,0,0,0]),7)
            catalogue_ids={e['eventId'] for e in catalog}
            for path in (obj/'public').glob('*-native.json.gz'):
                payload=json.loads(gzip.decompress(path.read_bytes()))
                self.assertEqual(payload['gridStage'],'ocetrac_processed_events')
                t=np.datetime64(payload['time'])
                subset=masks.sel(time=t,depth=payload['depth'])
                for lon,lat,code,event_ids,_ in payload['cells']:
                    self.assertTrue(event_ids)
                    self.assertTrue(set(event_ids)<=catalogue_ids)
                    self.assertTrue(all((obj/'public'/f'{eid}.json').exists() for eid in event_ids))
                    name={1:'thetao',2:'o2',4:'ph',3:'thetao_o2',5:'thetao_ph',6:'o2_ph',7:'thetao_o2_ph'}[code]
                    self.assertGreater(int(subset[name].sel(latitude=lat,longitude=lon)),0)
            self.assertFalse(list((obj/'public').glob('*-overview.json')))
        with patch('data_processing.pipeline.cache.process_window',side_effect=AssertionError('unchanged object recalculated')):
            self.assertEqual(build_cache(self.cfg,self.pipeline)['revision'],result['revision'])

    def test_value_sidecars_match_actual_values_thresholds_and_standard_deviation(self):
        build_cache(self.cfg,self.pipeline)
        index=self.index()
        obj=Path(self.pipeline['cache_root'])/'objects'/index['objects'][0]
        values=json.loads(gzip.decompress((obj/'public/2026-10-06-1-values-v1.json.gz').read_bytes()))
        native=json.loads(gzip.decompress((obj/'public/2026-10-06-1-native.json.gz').read_bytes()))
        self.assertEqual(values['metric'],'mean_positive_threshold_excess_std')
        self.assertEqual(len(values['cells']),len(native['cells']))
        for row,cell in zip(values['cells'],native['cells']):
            self.assertEqual(row[:2],cell[:2])
            np.testing.assert_allclose(row[2:5],[30,200,8.0],atol=1e-6)
            np.testing.assert_allclose(row[5:8],[29.5,202,8.01],atol=1e-6)
            np.testing.assert_allclose(row[8:11],np.std(np.arange(6))*np.array([1,4,.02]),rtol=1e-5)
            self.assertAlmostEqual(row[11],.5/np.std(np.arange(6)),places=4)

    def test_legacy_cache_enrichment_does_not_recompute_or_change_events(self):
        build_cache(self.cfg,self.pipeline)
        obj=Path(self.pipeline['cache_root'])/'objects'/self.index()['objects'][0]
        marker=json.loads((obj/'complete.json').read_text())
        marker.pop('mapValuesVersion')
        atomic_json(obj/'complete.json',marker)
        for path in (obj/'public').glob('*-values-v1.json.gz'):path.unlink()
        protected={p:p.read_bytes() for p in [obj/'masks.nc',obj/'public/events.json',*(obj/'public').glob('*-native.json.gz')]}
        with patch('data_processing.pipeline.cache.track_anomalies',side_effect=AssertionError('event masks recomputed')):
            build_cache(self.cfg,self.pipeline)
        self.assertTrue(list((obj/'public').glob('*-values-v1.json.gz')))
        self.assertTrue(all(p.read_bytes()==content for p,content in protected.items()))

    def test_intensity_directions_compound_mean_fill_and_unknown_reference(self):
        values=np.array([[31.,180,7.9],[29,210,8.1],[31,180,7.9],[31,180,7.9]])
        thresholds=np.tile([30,200,8.0],(4,1))
        scales=np.tile([2,10,.05],(4,1));scales[3,2]=np.nan
        result=intensity(values,thresholds,scales,np.array([7,7,2,7]))
        np.testing.assert_allclose(result[:3],[1.5,0.,2.])
        self.assertTrue(np.isnan(result[3]))
        std=reference_std(np.array([[1.,np.nan],[1.,1.],[1.,2.]]),3)
        self.assertTrue(np.isnan(std).all())

    def test_insufficient_reference_is_unknown(self):
        self.pipeline['recent_min_samples_per_month']=30
        build_cache(self.cfg,self.pipeline)
        self.assertTrue(all(f['knownCells']==0 and f['anomalyCells']==0 for f in self.index()['frames']))

    def test_enabled_morphology_publishes_final_footprint_not_raw_speckles(self):
        self.pipeline.update(morphology_radius=3,minimum_horizontal_cells=25,horizontal_area_quantile=.25)
        raw_root=Path(self.cfg['data_root'])
        for key,record in self.manifest['records'].items():
            last=record['period']=='2026-10-06'
            values={v:np.full((1,2,32,32),value,dtype='float32') for v,value in {'thetao':25,'o2':220,'ph':8.1}.items()}
            if last:
                for v,value in {'thetao':30,'o2':150,'ph':7.8}.items():
                    values[v][:,:,8:24,8:24]=value
                    values[v][:,:,2,2]=value
                for v,value in {'thetao':25,'o2':220,'ph':8.1}.items():values[v][:,:,16,16]=value
                values['ph'][:,:,17,17]=np.nan
            ds=xr.Dataset({v:(('time','depth','latitude','longitude'),a) for v,a in values.items()},
                coords={'time':[np.datetime64(record['period'])],'depth':[1.,10.],
                        'latitude':25+np.arange(32)*.25,'longitude':120+np.arange(32)*.25})
            path=raw_root/record['path'];ds.to_netcdf(path,engine='h5netcdf')
            record['sha256']=file_digest(path)
        atomic_json(raw_root/'manifest.json',self.manifest)
        build_cache(self.cfg,self.pipeline)
        obj=Path(self.pipeline['cache_root'])/'objects'/self.index()['objects'][0]
        with xr.open_dataset(obj/'masks.nc') as masks:
            self.assertEqual(int(masks.raw_classification[-1,0,2,2]),7)
            self.assertEqual(int(masks.classification[-1,0,2,2]),0)
            self.assertEqual(int(masks.raw_classification[-1,0,16,16]),0)
            self.assertEqual(int(masks.classification[-1,0,16,16]),7)
            self.assertEqual(int(masks.classification[-1,0,17,17]),0)
        payload=json.loads(gzip.decompress((obj/'public/2026-10-06-1-native.json.gz').read_bytes()))
        positions={(c[0],c[1]) for c in payload['cells']}
        self.assertIn((124.,29.),positions)
        self.assertNotIn((120.5,25.5),positions)
        catalog=json.loads((obj/'public/events.json').read_text())
        triple=next(e for e in catalog if e['variables']==['thetao','o2','ph'])
        detail=json.loads((obj/'public'/f'{triple["eventId"]}.json').read_text())
        self.assertGreater(detail['morphologyAddedVoxels'],0)
        self.assertTrue(detail['tracking']['morphological_filling'])
        report=validate_frame(Path(self.pipeline['cache_root']),'2026-10-06',1)
        self.assertTrue(report['valid'])
        self.assertGreater(report['removedRawCells'],0)
        self.assertGreater(report['morphologyAddedCells'],0)
        self.assertGreater(report['eventMembershipsChecked'],report['eventCells'])

    def test_new_snapshot_publishes_new_version_without_overwriting_old_one(self):
        first=build_cache(self.cfg,self.pipeline)
        old_index=Path(self.pipeline['cache_root'])/'public/generations'/f'{first["revision"]}.json'
        previous=old_index.read_bytes()
        self.add('2026-10-07',7,'recent')
        second=build_cache(self.cfg,self.pipeline)
        self.assertNotEqual(first['revision'],second['revision'])
        self.assertEqual(old_index.read_bytes(),previous)
        self.assertEqual(len(self.index()['frames']),14)
        self.assertEqual(self.index()['frames'][-1]['date'],'2026-10-07')

    def test_future_samples_do_not_enter_recent_reference(self):
        self.add('2099-10-07',10,'recent')
        build_cache(self.cfg,self.pipeline)
        index=self.index()
        obj=Path(self.pipeline['cache_root'])/'objects'/index['objects'][0]
        metadata=json.loads((obj/'complete.json').read_text())
        self.assertEqual(metadata['referenceSamples']['10'],6)
        future=[f for f in index['frames'] if f['date']=='2099-10-07']
        self.assertTrue(all(f['forecast'] and f['knownCells']>0 for f in future))

    def test_monthly_baseline_preserves_month_duration_and_scale(self):
        for year,i in ((1993,0),(1994,1),(1995,2)):
            self.add(f'{year}-09-01',i,'historical')
        build_cache(self.cfg,self.pipeline)
        index=self.index()
        frame=next(f for f in index['frames'] if f['date']=='1995-09-01')
        obj=Path(self.pipeline['cache_root'])/'objects'/frame['tiles'][0]['object']
        catalog=json.loads((obj/'public/events.json').read_text())
        triple=next(e for e in catalog if e['type']=='三要素复合事件')
        self.assertEqual(triple['timeScale'],'monthly')
        self.assertEqual(triple['durationSteps'],1)
        self.assertEqual(triple['endTime'],'1995-09-30')
        self.assertEqual(triple['durationDays'],30)

    def test_incomplete_global_frames_not_published(self):
        self.cfg['bbox']=[120,122,25,26]
        # Re-key profile; only the first of two required spatial tiles exists.
        profile=profile_id(self.cfg)
        self.manifest['records']={key.replace(self.profile,profile):record for key,record in self.manifest['records'].items()}
        atomic_json(Path(self.cfg['data_root'])/'manifest.json',self.manifest)
        with self.assertRaisesRegex(ValueError,'No complete global period'):
            build_cache(self.cfg,self.pipeline)
        self.assertFalse((Path(self.pipeline['cache_root'])/'public/latest.json').exists())

    def test_failure_preserves_previous_publication(self):
        build_cache(self.cfg,self.pipeline)
        latest=Path(self.pipeline['cache_root'])/'public/latest.json'
        before=latest.read_bytes()
        self.add('2026-10-07',10,'recent')
        record=list(self.manifest['records'].values())[-1]
        (Path(self.cfg['data_root'])/record['path']).write_bytes(b'corrupted')
        with self.assertRaises(ValueError):
            build_cache(self.cfg,self.pipeline)
        self.assertEqual(latest.read_bytes(),before)

    def test_history_job_requests_full_1993_start_and_batches(self):
        with patch('data_processing.pipeline.runner.run_sync',return_value={'status':'partial','remaining':100}) as download, patch('data_processing.pipeline.runner.build_cache',return_value={'revision':'abc'}):
            run_once(self.cfg,self.pipeline,'history',client=object())
        self.assertEqual(str(download.call_args.kwargs['start']),'1993-01-01')
        self.assertEqual(download.call_args.kwargs['limit'],36)
        self.assertEqual(download.call_args.kwargs['mode'],'historical')

    def test_publication_permission_boundary(self):
        with self.assertRaises(ValueError):
            public_json(self.root/'not-public.json',{})

    def test_vectorized_percentiles_match_numpy_with_missing_values(self):
        rng=np.random.default_rng(2026)
        values=rng.normal(size=(30,3,8,12)).astype('float32')
        values[rng.random(values.shape)<.25]=np.nan
        values[:,:,0,0]=np.nan
        import warnings
        for q in (.1,.9):
            with warnings.catch_warnings():
                warnings.simplefilter('ignore',RuntimeWarning)
                expected=np.nanquantile(values.astype('float64'),q,axis=0).astype('float32')
            expected[np.isfinite(values).sum(axis=0)<10]=np.nan
            np.testing.assert_array_equal(finite_quantile(values,q,10),expected)

    def test_processed_labels_only_and_inclusive_memberships(self):
        codes=np.array([[7,7,1,0],[2,7,1,0],[0,0,0,0],[0,0,0,0]],dtype='uint8')
        known=np.ones((4,4),dtype=bool)
        known[1,0]=False
        triple=np.zeros((4,4),dtype=int)
        triple[0,0]=1
        heat=np.zeros((4,4),dtype=int)
        heat[0,:2]=2
        label_vars={'thetao_o2_ph':(('latitude','longitude'),triple), 'thetao':(('latitude','longitude'),heat)}
        processed=processed_classification(codes,known,label_vars)
        labels={key:value[1] for key,value in label_vars.items()}
        lookup={7:{1:'triple'},1:{2:'heat'}}
        lat=np.array([25.125,25.375,25.625,25.875])
        lon=np.array([120.125,120.375,120.625,120.875])
        native=compact_cells(processed,known,lat,lon,labels,lookup)
        self.assertEqual(len(native),2)
        self.assertEqual(native[0],[120.125,25.125,7,['triple','heat'],1])
        self.assertEqual(native[1][2:4],[1,['heat']])
        with self.assertRaisesRegex(ValueError,'lacks a retained'):
            compact_cells(codes,known,lat,lon,labels,lookup)

    def test_separate_singles_never_invent_an_untracked_compound(self):
        raw=np.zeros((2,2),dtype='uint8')
        labels=np.ones((2,2),dtype=int)
        result=processed_classification(raw,np.ones_like(raw,dtype=bool),
            {'thetao':((),labels),'o2':((),labels)})
        self.assertTrue(np.all(result==1))
        self.assertFalse(np.any(result==3))

    def test_sparse_tracker_matches_upstream_labels_and_lineage(self):
        rng=np.random.default_rng(2026)
        for cutoff in (0.,.3,.75):
            for weighted in (False,True):
                binary=rng.random((8,3,8,12))>.8
                # Include explicit separated fragments, reunion and empty slice.
                binary[2]=False
                coords={'time':np.arange('2026-10-01','2026-10-09',dtype='datetime64[D]'),
                        'depth':[1.,10.,20.], 'latitude':np.arange(8.), 'longitude':np.arange(12.)}
                mask=xr.DataArray(binary,dims=tuple(coords),coords=coords)
                ds=attach_time_support(xr.Dataset({'thetao':mask.astype(float)}),'daily')
                weights=rng.random(binary.shape[1:])+1 if weighted else None
                upstream=track_anomalies(mask,ds,TrackingConfig(containment_threshold=cutoff),weights)
                sparse=track_anomalies(mask,ds,TrackingConfig(containment_threshold=cutoff,backend='sparse'),weights)
                np.testing.assert_array_equal(upstream.labels,sparse.labels)
                np.testing.assert_array_equal(upstream.objects,sparse.objects)
                self.assertEqual(len(upstream.links),len(sparse.links))
                for a,b in zip(upstream.links,sparse.links):
                    self.assertAlmostEqual(a['containment_score'],b['containment_score'])
                    self.assertEqual({k:v for k,v in a.items() if k!='containment_score'},
                                     {k:v for k,v in b.items() if k!='containment_score'})


if __name__=='__main__':
    unittest.main()
